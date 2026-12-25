#!/usr/bin/env node
'use strict';

const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
globalThis.prksOwnerResource = require(path.join(rootDir, 'frontend/js/owner-resource.js'));
const tc = require(path.join(rootDir, 'frontend/js/tab-context.js'));

const {
    createPrksTabContext,
    prksEnsureTabContext,
    prksGetTabContext,
    prksDestroyTabContext,
    prksDestroyAllTabContexts,
    prksMountTabContext,
    prksWarmParkTabContext,
    prksResumeWarmTabContext,
    prksUnmountTabContext,
    prksForEachMountedTabContext,
    prksForEachLiveTabContext,
    prksTabContextDebugSnapshot,
    prksContextFromElement,
    prksApplyOwnedWorkEntity,
} = tc;

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

function makeHost() {
    const kids = [];
    const host = {
        children: kids,
        innerHTML: '',
        appendChild: function (c) {
            kids.push(c);
            c.parentNode = host;
            return c;
        },
        removeChild: function (c) {
            const i = kids.indexOf(c);
            if (i >= 0) kids.splice(i, 1);
            c.parentNode = null;
            return c;
        },
        querySelector: function (sel) {
            if (sel && String(sel).indexOf('prks-tab-root') !== -1) return kids[0] || null;
            return null;
        },
        querySelectorAll: function () {
            return kids.slice();
        },
    };
    return host;
}

prksDestroyAllTabContexts();

const warmParking = makeHost();
const warmVisible = makeHost();
const warmContexts = [];
const warmRoots = [];
const warmRuntimes = [];
const warmDisposeCounts = [0, 0, 0, 0];
const warmResizeCounts = [0, 0, 0, 0];
for (let i = 0; i < 4; i++) {
    const ctx = prksEnsureTabContext('warm-' + i);
    ctx.mount(makeHost());
    ctx.beginRoute({ name: 'work', hash: '#/works/W' + i });
    const runtime = {
        resize: function () { warmResizeCounts[i] += 1; },
    };
    ctx.registerResource(ctx.resourceTicket(), { kind: 'pdf', value: runtime, suspendable: true, dispose: function () { warmDisposeCounts[i] += 1; } });
    warmContexts.push(ctx);
    warmRoots.push(ctx.root);
    warmRuntimes.push(runtime);
    assert('warm park ' + i, prksWarmParkTabContext(ctx.tabId, warmParking));
}
assertEq('warm LRU bounded at three', prksTabContextDebugSnapshot().warmParkedCount, 3);
assert('oldest warm context evicted', warmContexts[0].suspended === false && warmContexts[0].root === null);
assertEq('oldest runtime destroyed once', warmDisposeCounts[0], 1);
assert('three newest stay suspended', warmContexts.slice(1).every(function (ctx) { return ctx.suspended; }));

const resumedRoot = warmContexts[1].root;
const resumedRuntime = warmContexts[1].getResource('pdf');
assert('warm resume succeeds', prksResumeWarmTabContext('warm-1', warmVisible) === warmContexts[1]);
assert('warm resume preserves context', prksGetTabContext('warm-1') === warmContexts[1]);
assert('warm resume preserves root', warmContexts[1].root === resumedRoot && resumedRoot === warmRoots[1]);
assert('warm resume preserves PDF runtime', warmContexts[1].getResource('pdf') === resumedRuntime && resumedRuntime === warmRuntimes[1]);
assertEq('warm resume requests resize once', warmResizeCounts[1], 1);
assertEq('warm resume does not dispose runtime', warmDisposeCounts[1], 0);
prksDestroyTabContext('warm-1');
assertEq('closing resumed warm PDF destroys once', warmDisposeCounts[1], 1);
prksDestroyTabContext('warm-2');
assertEq('closing parked warm PDF destroys once', warmDisposeCounts[2], 1);
prksDestroyAllTabContexts();
assertEq('warm cache empty after teardown', prksTabContextDebugSnapshot().warmParkedCount, 0);
const plain = prksMountTabContext('warm-plain', makeHost());
assert('a page without a PDF is not parked warm', !prksWarmParkTabContext('warm-plain', warmParking) && !plain.suspended);
prksDestroyAllTabContexts();

const iteratorParking = makeHost();
const iteratorA = prksEnsureTabContext('iterator-a');
const iteratorB = prksEnsureTabContext('iterator-b');
const iteratorC = prksEnsureTabContext('iterator-c');
const iteratorD = prksEnsureTabContext('iterator-d');
iteratorA.mount(makeHost());
iteratorB.mount(makeHost());
iteratorB.registerResource(iteratorB.resourceTicket(), { kind: 'pdf', value: {}, suspendable: true, dispose: function () {} });
assert('iterator B warm-suspends', prksWarmParkTabContext(iteratorB.tabId, iteratorParking));
iteratorC.mount(makeHost());
iteratorC.unmount('cold-park');
iteratorD.mount(makeHost());
iteratorD.destroy();
const mountedIteratorIds = [];
const liveIteratorIds = [];
prksForEachMountedTabContext(function (ctx) { mountedIteratorIds.push(ctx.tabId); });
prksForEachLiveTabContext(function (ctx) { liveIteratorIds.push(ctx.tabId); });
assertEq('mounted iterator sees visible A only', mountedIteratorIds.join(','), 'iterator-a');
assertEq('live iterator sees visible A and warm B', liveIteratorIds.join(','), 'iterator-a,iterator-b');
prksDestroyAllTabContexts();

const a = createPrksTabContext('tab-1');
const b = createPrksTabContext('tab-2');
assert('ctx A != ctx B', a !== b);
assert('person drafts start empty', a.ui.personProfileDraft === null && b.ui.personProfileDraft === null);
a.ui.personProfileDraft = { personId: 'person-a', groups: [{ id: 'group-a', name: 'Alpha' }] };
b.ui.personProfileDraft = { personId: 'person-b', groups: [{ id: 'group-b', name: 'Beta' }] };
a.ui.personProfileDraft.groups.push({ id: 'group-c', name: 'Gamma' });
assert('person drafts are independent objects', a.ui.personProfileDraft !== b.ui.personProfileDraft);
assertEq('person draft group mutation stays isolated', b.ui.personProfileDraft.groups.length, 1);
assertEq('tabId A', a.tabId, 'tab-1');
assertEq('tabId B', b.tabId, 'tab-2');
assert('domId A pdf != B pdf', a.domId('pdf-viewer') !== b.domId('pdf-viewer'));
assertEq('domId A shape', a.domId('pdf-viewer'), 'prks-tab-tab-1-pdf-viewer');
assertEq('domId B shape', b.domId('research-notes-editor'), 'prks-tab-tab-2-research-notes-editor');
assert('domId sanitizes', a.domId('x y') !== a.domId('pdf-viewer'));

const genA0 = a.generation;
const genB0 = b.generation;
const genA1 = a.beginRoute({ name: 'work', hash: '#/works/W1' });
assertEq('A begin gen', genA1, genA0 + 1);
assertEq('B gen unchanged', b.generation, genB0);
assert('A isCurrent new', a.isCurrent(genA1) === false);
a.mounted = true;
assert('A isCurrent when mounted', a.isCurrent(genA1));
assert('A not current old', a.isCurrent(genA0) === false);
const foldA1 = a.beginFolderHierarchyRefresh('full');
const foldA2 = a.beginFolderHierarchyRefresh('full');
assert('folder hierarchy refresh older stale', a.isFolderHierarchyRefreshCurrent(foldA1) === false);
assert('folder hierarchy refresh newest current', a.isFolderHierarchyRefreshCurrent(foldA2) === true);
const foldSel = a.beginFolderHierarchyRefresh('selection');
assert('selection does not invalidate full', a.isFolderHierarchyRefreshCurrent(foldA2) === true);
assert('selection current alongside full', a.isFolderHierarchyRefreshCurrent(foldSel) === true);
const fullBeforeRoute = a.folderHierarchyFullGeneration;
const selBeforeRoute = a.folderHierarchySelectionGeneration;
a.beginRoute({ name: 'folder-detail', hash: '#/folders/x' });
assertEq('beginRoute advances full hierarchy gen', a.folderHierarchyFullGeneration, fullBeforeRoute + 1);
assertEq('beginRoute advances selection hierarchy gen', a.folderHierarchySelectionGeneration, selBeforeRoute + 1);
assert('beginRoute invalidates pre-route full', a.isFolderHierarchyRefreshCurrent(foldA2) === false);
assert('beginRoute invalidates pre-route selection', a.isFolderHierarchyRefreshCurrent(foldSel) === false);
a.mounted = false;

const hostA = makeHost();
const hostB = makeHost();
a.mount(hostA);
b.mount(hostB);
assert('A mounted', a.mounted);
assert('B mounted', b.mounted);
assert('A root != B root', a.root !== b.root);
assertEq('A root tab id', a.root.getAttribute('data-prks-tab-id'), 'tab-1');
assertEq('B root tab id', b.root.getAttribute('data-prks-tab-id'), 'tab-2');

a.root.querySelector = function (sel) {
    return sel === '[data-prks-role="pdf-viewer"]' ? { id: 'A-pdf' } : null;
};
b.root.querySelector = function (sel) {
    return sel === '[data-prks-role="pdf-viewer"]' ? { id: 'B-pdf' } : null;
};
assertEq('query A own', a.query('[data-prks-role="pdf-viewer"]').id, 'A-pdf');
assertEq('query B own', b.query('[data-prks-role="pdf-viewer"]').id, 'B-pdf');
assert('query A not B', a.query('[data-prks-role="pdf-viewer"]').id !== 'B-pdf');

const genA = a.beginRoute({ name: 'work' });
const genB = b.beginRoute({ name: 'person' });
const sigA = a.abortController.signal;
const sigB = b.abortController.signal;
a.abortController.abort();
assert('A aborted', !!(sigA.aborted || sigA.aborted === true));
assert('B abort isolated', !sigB.aborted);

let disposedA = 0;
let disposedB = 0;
a.registerResource(a.resourceTicket(), {
    kind: 'pdf',
    value: { id: 'pdf-a' },
    suspendable: true,
    dispose: function () {
            disposedA += 1;
        },
});
b.registerResource(b.resourceTicket(), {
    kind: 'pdf',
    value: { id: 'pdf-b' },
    suspendable: true,
    dispose: function () {
            disposedB += 1;
        },
});
assertEq('get A pdf', a.getResource('pdf').id, 'pdf-a');
assertEq('get B pdf', b.getResource('pdf').id, 'pdf-b');
a.clearResource('pdf');
assertEq('dispose A once', disposedA, 1);
assertEq('B pdf still live', b.getResource('pdf').id, 'pdf-b');
assertEq('B not disposed', disposedB, 0);

let cleanA = 0;
let cleanB = 0;
a.registerCleanup(function () {
    cleanA += 1;
});
b.registerCleanup(function () {
    cleanB += 1;
});
a.unmount('park');
a.unmount('park');
assertEq('unmount A cleanup once', cleanA, 1);
assertEq('unmount B cleanup untouched', cleanB, 0);
assertEq('A resources empty', a.resources.size, 0);
assertEq('A timers empty', a.timers.size, 0);
assert('A abort cleared', a.abortController === null);
assert('A not mounted', a.mounted === false);
assert('A entity cleared', a.entity === null);

let disposedGraph = 0;
b.registerResource(b.resourceTicket(), {
    kind: 'researchGraph',
    value: { id: 'g' },
    suspendable: false,
    dispose: function () {
        disposedGraph += 1;
    },
});
b.setResource('wikiTitleMap', { alpha: 'a' });
b.destroy();
b.destroy();
assertEq('destroy B pdf disposer once', disposedB, 1);
assertEq('destroy B graph disposer once', disposedGraph, 1);
assertEq('destroy B clears ordinary values', b.resources.size, 0);
assert('B destroyed flag', b.destroyed);

const reg = prksEnsureTabContext('tab-reg');
assert('ensure same', prksEnsureTabContext('tab-reg') === reg);
assert('get matches', prksGetTabContext('tab-reg') === reg);
prksDestroyTabContext('tab-reg');
assert('get after destroy', prksGetTabContext('tab-reg') === null);

const hostBg = makeHost();
prksEnsureTabContext('bg-1');
assert('background ensure not mounted', prksGetTabContext('bg-1').mounted === false);
assertEq('background no resources', prksGetTabContext('bg-1').resources.size, 0);
prksMountTabContext('bg-1', hostBg);
assert('first activation mounted', prksGetTabContext('bg-1').mounted === true);
prksUnmountTabContext('bg-1', 'park');
assert('parked still registered', !!prksGetTabContext('bg-1'));
assert('parked inert', prksGetTabContext('bg-1').mounted === false);
prksDestroyTabContext('bg-1');
assert('close removes registry', prksGetTabContext('bg-1') === null);

const snap = prksTabContextDebugSnapshot();
assert('debug has mountedCount', typeof snap.mountedCount === 'number');
assert('debug no route field', snap.contexts.every(function (row) {
    return !Object.prototype.hasOwnProperty.call(row, 'route');
}));

const fromEl = prksContextFromElement(null);
assert('fromElement null', fromEl === null);

prksDestroyAllTabContexts();
assertEq('destroy all empty', prksTabContextDebugSnapshot().contexts.length, 0);

prksDestroyAllTabContexts();
const host1 = makeHost();
const host2 = makeHost();
const host3 = makeHost();
prksMountTabContext('stack-a', host1);
assertEq('stacked one mounted', prksTabContextDebugSnapshot().mountedCount, 1);
prksMountTabContext('tile-b', host2);
assertEq('tiled two mounted', prksTabContextDebugSnapshot().mountedCount, 2);
prksMountTabContext('over-c', host3);
assert('module allows third mount', prksTabContextDebugSnapshot().mountedCount >= 2);
prksUnmountTabContext('over-c', 'park');
prksUnmountTabContext('tile-b', 'park');
assertEq('parked B inert root', prksGetTabContext('tile-b').root, null);
assertEq('parked B no abort', prksGetTabContext('tile-b').abortController, null);
assertEq('parked B resources', prksGetTabContext('tile-b').resources.size, 0);
assertEq('parked B timers', prksGetTabContext('tile-b').timers.size, 0);
prksDestroyAllTabContexts();

prksDestroyAllTabContexts();

/* Warm suspend must dismiss a body-mounted quick preview keyed to this pane's
 * thumbs before moveRoot — source stays connected in parking, so prune-on-detach
 * would miss it. Scoped to ctx.root so another visible tile's preview is left alone. */
{
    const parkHost = makeHost();
    const visible = makeHost();
    const otherVisible = makeHost();
    let released = [];
    globalThis.prksReleaseWorkThumbPreview = function (rootEl) {
        released.push(rootEl);
        const src = globalThis.__prksWorkThumbPreviewSource;
        if (!src || !rootEl) return;
        let under = false;
        let n = src;
        while (n) {
            if (n === rootEl) {
                under = true;
                break;
            }
            n = n.parentNode;
        }
        if (under) globalThis.__prksWorkThumbPreviewSource = null;
    };

    const warmCtx = prksEnsureTabContext('preview-warm');
    warmCtx.mount(visible);
    warmCtx.registerResource(warmCtx.resourceTicket(), { kind: 'pdf', value: {}, suspendable: true, dispose: function () {} });
    const thumb = { parentNode: null, isConnected: true };
    warmCtx.root.appendChild(thumb);
    globalThis.__prksWorkThumbPreviewSource = thumb;

    const otherCtx = prksEnsureTabContext('preview-other');
    otherCtx.mount(otherVisible);
    const otherThumb = { parentNode: null, isConnected: true };
    otherCtx.root.appendChild(otherThumb);

    assert('warm park with preview open', prksWarmParkTabContext(warmCtx.tabId, parkHost));
    assert('suspend released against warm root', released.indexOf(warmCtx.root) !== -1);
    assertEq('warm park cleared this pane preview source', globalThis.__prksWorkThumbPreviewSource, null);
    assert('warm root still alive after suspend', !!warmCtx.root && warmCtx.suspended);

    released = [];
    globalThis.__prksWorkThumbPreviewSource = otherThumb;
    assert('warm park other pane untouched source before', globalThis.__prksWorkThumbPreviewSource === otherThumb);
    /* Warm-parking the already-suspended context is a no-op; park a fresh PDF instead. */
    const warm2 = prksEnsureTabContext('preview-warm-2');
    warm2.mount(makeHost());
    warm2.registerResource(warm2.resourceTicket(), { kind: 'pdf', value: {}, suspendable: true, dispose: function () {} });
    assert('warm park second PDF', prksWarmParkTabContext(warm2.tabId, parkHost));
    assert('second park release did not clear other tile source', globalThis.__prksWorkThumbPreviewSource === otherThumb);

    delete globalThis.prksReleaseWorkThumbPreview;
    delete globalThis.__prksWorkThumbPreviewSource;
    prksDestroyAllTabContexts();
}

{
    const owner = prksEnsureTabContext('move-fails');
    owner.mount(makeHost());
    owner.beginRoute({ name: 'work', hash: '#/works/move' });
    const calls = [];
    const value = {};
    owner.registerResource(owner.resourceTicket(), {
        kind: 'pdf',
        value: value,
        suspendable: true,
        suspend: function () { calls.push('suspend'); },
        resume: function () { calls.push('resume'); },
        dispose: function () { calls.push('dispose'); },
    });
    assertEq('a park without a host is refused', owner.suspend(null), false);
    assert('a refused park leaves the pane mounted', owner.mounted && !owner.suspended);
    assertEq('a refused park does not suspend the reader', calls.join(','), '');
    assert('the pane parks once a host exists', owner.suspend(makeHost()));
    assertEq('a return without a host is refused', owner.resume(null), false);
    assert('a refused return leaves the pane parked', owner.suspended && !owner.mounted);
    assertEq('a refused return does not resume the reader', calls.join(','), 'suspend');
    prksDestroyAllTabContexts();
}

{
    const editing = prksEnsureTabContext('park-editing');
    editing.mount(makeHost());
    editing.registerResource(editing.resourceTicket(), { kind: 'pdf', value: {}, suspendable: true, dispose: function () {} });
    editing.ui.workDetailsMode = 'metadata';
    assertEq('a tab with an open metadata editor is not kept warm', prksWarmParkTabContext('park-editing', makeHost()), false);
    assert('its pane stays mounted', editing.mounted);
    editing.ui.personProfileDraft = { personId: 'person-a' };
    editing.beginRoute({ name: 'folders', hash: '#/folders' });
    assertEq('a new route drops the person draft', editing.ui.personProfileDraft, null);
    prksDestroyAllTabContexts();
}

{
    const reader = prksEnsureTabContext('owned-work');
    reader.mount(makeHost());
    const shown = { id: 'work-b' };
    reader.setEntity('work', shown);
    assertEq('a late read of the previous Work is refused', prksApplyOwnedWorkEntity(reader, 'work-a', { id: 'work-a' }), false);
    assert('the shown Work stays', reader.getEntity('work') === shown);
    const fresh = { id: 'work-b', title: 'Fresh' };
    assertEq('a fresh read of the shown Work is accepted', prksApplyOwnedWorkEntity(reader, 'work-b', fresh), true);
    assert('the fresh read is shown', reader.getEntity('work') === fresh);
    prksDestroyAllTabContexts();
}

let boom = 0;
const c = createPrksTabContext('tab-boom');
c.registerCleanup(function () {
    boom += 1;
    throw new Error('cleanup boom');
});
c.registerCleanup(function () {
    boom += 10;
});
c.destroy();
assertEq('cleanup continues after throw', boom, 11);

{
    const main = prksEnsureTabContext('resource-main');
    const side = prksEnsureTabContext('resource-side');
    main.mount(makeHost());
    side.mount(makeHost());
    main.beginRoute({ name: 'research-graph', hash: '#/graph' });
    side.beginRoute({ name: 'research-graph', hash: '#/graph' });
    let mainDisposes = 0;
    let sideDisposes = 0;
    const mainGraph = { id: 'main' };
    const sideGraph = { id: 'side' };
    main.registerResource(main.resourceTicket(), {
        kind: 'researchGraph',
        value: mainGraph,
        suspendable: false,
        dispose: function () { mainDisposes += 1; },
    });
    side.registerResource(side.resourceTicket(), {
        kind: 'researchGraph',
        value: sideGraph,
        suspendable: false,
        dispose: function () { sideDisposes += 1; },
    });
    assert('role swap keeps main graph', main.readResource('researchGraph') === mainGraph && mainDisposes === 0);
    assert('role swap keeps secondary graph', side.readResource('researchGraph') === sideGraph && sideDisposes === 0);
    assert('role swap leaves both mounted', main.mounted && side.mounted);

    const replaced = main.registerResource(main.resourceTicket(), {
        kind: 'researchGraph',
        value: { id: 'main-2' },
        dispose: function () { mainDisposes += 1; },
    });
    assertEq('same owner replace result', replaced, 'replaced');
    assertEq('same owner replace disposes once', mainDisposes, 1);
    assert('secondary untouched by main replace', side.readResource('researchGraph') === sideGraph && sideDisposes === 0);

    prksDestroyTabContext('resource-main');
    prksDestroyTabContext('resource-main');
    assertEq('destroying main disposes its graph once', mainDisposes, 2);
    assertEq('destroying main leaves the secondary graph', sideDisposes, 0);
    assert('secondary graph remains', side.readResource('researchGraph') === sideGraph);

    const warm = prksEnsureTabContext('resource-warm');
    warm.mount(makeHost());
    warm.beginRoute({ name: 'work', hash: '#/works/warm' });
    let warmGraphDisposes = 0;
    let warmPdfDisposes = 0;
    const pdf = { id: 'pdf' };
    const warmTicket = warm.resourceTicket();
    warm.registerResource(warmTicket, {
        kind: 'researchGraph',
        value: { id: 'warm-graph' },
        suspendable: false,
        dispose: function () { warmGraphDisposes += 1; },
    });
    warm.registerResource(warm.resourceTicket(), { kind: 'pdf', value: pdf, suspendable: true, dispose: function () { warmPdfDisposes += 1; } });
    assert('warm suspend parks the pdf owner', warm.suspend(makeHost()));
    assertEq('warm suspend releases the graph once', warmGraphDisposes, 1);
    assertEq('warm suspend keeps the pdf resource', warm.getResource('pdf'), pdf);
    assertEq('warm suspend does not dispose pdf', warmPdfDisposes, 0);
    const lateGraph = warm.registerResource(warm.resourceTicket(), {
        kind: 'researchGraph',
        value: { id: 'late-graph' },
        suspendable: false,
        dispose: function () { warmGraphDisposes += 1; },
    });
    assertEq('parked owner rejects a later graph', lateGraph, 'rejected');
    assertEq('parked owner does not attach the later graph', warm.getResource('researchGraph'), undefined);
    assert('warm park leaves the captured ticket current', warm.resourceRegistry.accepts(warmTicket));
    let latePdfSuspends = 0;
    let latePdfResumes = 0;
    let latePdfDisposes = 0;
    const latePdf = { id: 'late-pdf' };
    const latePdfResult = warm.registerResource(warm.resourceTicket(), {
        kind: 'pdf',
        value: latePdf,
        suspendable: true,
        dispose: function () { latePdfDisposes += 1; },
        suspend: function () { latePdfSuspends += 1; },
        resume: function () { latePdfResumes += 1; },
    });
    assertEq('parked owner replaces the pdf slot with a later suspendable pdf', latePdfResult, 'replaced');
    assertEq('later pdf is readable while parked', warm.getResource('pdf'), latePdf);
    assertEq('later pdf is the same registry read', warm.readResource('pdf'), latePdf);
    assertEq('later pdf suspend hook ran once', latePdfSuspends, 1);
    assertEq('replacing the parked pdf disposes the previous once', warmPdfDisposes, 1);
    assert('warm resume reuses the context', warm.resume(makeHost()));
    assertEq('resume runs the later pdf hook once', latePdfResumes, 1);
    assertEq('resume does not dispose the later pdf', latePdfDisposes, 0);
    assertEq('warm resume does not recreate the graph', warm.getResource('researchGraph'), undefined);
    assertEq('warm resume does not dispose the replaced pdf again', warmPdfDisposes, 1);
    warm.unmount('cold');
    assertEq('cold unmount does not dispose the replaced pdf again', warmPdfDisposes, 1);
    assertEq('cold unmount disposes the later pdf once', latePdfDisposes, 1);
    assertEq('cold unmount does not dispose the graph again', warmGraphDisposes, 1);

    const cold = prksEnsureTabContext('resource-cold');
    cold.mount(makeHost());
    cold.beginRoute({ name: 'research-graph', hash: '#/graph' });
    let coldDisposes = 0;
    cold.registerResource(cold.resourceTicket(), {
        kind: 'researchGraph',
        value: { id: 'cold' },
        dispose: function () { coldDisposes += 1; },
    });
    cold.unmount('cold-park');
    cold.unmount('cold-park');
    assertEq('cold park disposes the graph once', coldDisposes, 1);

    const routed = prksEnsureTabContext('resource-route');
    routed.mount(makeHost());
    const generationA = routed.beginRoute({ name: 'research-graph', hash: '#/graph' });
    const ticketA = routed.resourceTicket(generationA);
    let routeDisposes = 0;
    routed.registerResource(ticketA, {
        kind: 'researchGraph',
        value: { id: 'A' },
        dispose: function () { routeDisposes += 1; },
    });
    const generationB = routed.beginRoute({ name: 'research-graph', hash: '#/graph?focus=concept:C-1' });
    assertEq('route replacement disposes the previous graph', routeDisposes, 1);
    const staleAttach = routed.registerResource(ticketA, {
        kind: 'researchGraph',
        value: { id: 'stale' },
        dispose: function () { routeDisposes += 1; },
    });
    routed.registerResource(routed.resourceTicket(generationB), {
        kind: 'researchGraph',
        value: { id: 'B' },
        dispose: function () { routeDisposes += 1; },
    });
    assertEq('stale generation cannot attach', staleAttach, 'rejected');
    assertEq('current route owns the replacement graph', routed.readResource('researchGraph').id, 'B');

    prksDestroyTabContext('same-tab');
    const previous = prksEnsureTabContext('same-tab');
    previous.mount(makeHost());
    previous.beginRoute({ name: 'research-graph', hash: '#/graph' });
    const previousTicket = previous.resourceTicket();
    prksDestroyTabContext('same-tab');
    const replacement = prksEnsureTabContext('same-tab');
    replacement.mount(makeHost());
    replacement.beginRoute({ name: 'research-graph', hash: '#/graph' });
    let foreignDisposes = 0;
    const foreign = replacement.registerResource(previousTicket, {
        kind: 'researchGraph',
        value: { id: 'foreign' },
        dispose: function () { foreignDisposes += 1; },
    });
    assertEq('replacement context rejects the old owner ticket', foreign, 'rejected');
    assertEq('old ticket does not dispose a graph it never owned', foreignDisposes, 0);
    assertEq('replacement context has no planted graph', replacement.getResource('researchGraph'), undefined);

    const parked = prksEnsureTabContext('resource-cold-ticket');
    parked.mount(makeHost());
    const parkedGeneration = parked.beginRoute({ name: 'research-graph', hash: '#/graph' });
    const parkedTicket = parked.resourceTicket();
    let parkedDisposes = 0;
    parked.registerResource(parkedTicket, {
        kind: 'researchGraph',
        value: { id: 'before-park' },
        dispose: function () { parkedDisposes += 1; },
    });
    prksUnmountTabContext('resource-cold-ticket', 'park');
    assert('cold park leaves the context alive', !parked.destroyed);
    assertEq('cold park does not change the route generation', parked.generation, parkedGeneration);
    let lateDisposes = 0;
    const late = parked.registerResource(parkedTicket, {
        kind: 'researchGraph',
        value: { id: 'late' },
        dispose: function () { lateDisposes += 1; },
    });
    assertEq('cold park rejects a ticket captured while mounted', late, 'rejected');
    assertEq('cold park does not attach the late graph', parked.getResource('researchGraph'), undefined);
    assertEq('rejected late registration keeps its disposer', lateDisposes, 0);
    assertEq('cold park disposed the mounted graph once', parkedDisposes, 1);
    assert('cold park does not leave the captured ticket current', !parked.resourceRegistry.accepts(parkedTicket));

    parked.mount(makeHost());
    assert('remount does not revive the pre-park ticket', !parked.resourceRegistry.accepts(parkedTicket));
    const remountLate = parked.registerResource(parkedTicket, {
        kind: 'researchGraph',
        value: { id: 'remount-old' },
        dispose: function () { lateDisposes += 1; },
    });
    assertEq('remount rejects the pre-park ticket', remountLate, 'rejected');
    assertEq('remount does not attach the pre-park graph', parked.getResource('researchGraph'), undefined);
    assertEq('remount does not run the rejected disposer', lateDisposes, 0);
    assertEq('remount keeps the route generation', parked.generation, parkedGeneration);
    const afterRemount = parked.registerResource(parked.resourceTicket(), {
        kind: 'researchGraph',
        value: { id: 'after-remount' },
        dispose: function () { lateDisposes += 1; },
    });
    assertEq('a ticket taken after remount attaches', afterRemount, 'attached');
    assertEq('remounted owner reads the new graph', parked.getResource('researchGraph').id, 'after-remount');

    const beforeRoute = parked.resourceTicket();
    const nextGeneration = parked.beginRoute({ name: 'research-graph', hash: '#/graph?next=1' });
    assert('beginRoute stays mounted', parked.mounted);
    assertEq('beginRoute advances generation', nextGeneration, parkedGeneration + 1);
    let routeDisposer = 0;
    const routeAttach = parked.registerResource(parked.resourceTicket(), {
        kind: 'researchGraph',
        value: { id: 'after-route' },
        dispose: function () { routeDisposer += 1; },
    });
    assertEq('beginRoute accepts the new generation', routeAttach, 'attached');
    assertEq('beginRoute graph is readable', parked.getResource('researchGraph').id, 'after-route');
    const staleRoute = parked.registerResource(beforeRoute, {
        kind: 'researchGraph',
        value: { id: 'stale-route' },
        dispose: function () { routeDisposer += 1; },
    });
    assertEq('beginRoute rejects the previous ticket', staleRoute, 'rejected');
    assertEq('beginRoute keeps the new graph', parked.getResource('researchGraph').id, 'after-route');
    assertEq('rejected beginRoute registration keeps its disposer', routeDisposer, 0);

    const pdfSlot = prksEnsureTabContext('resource-pdf-slot');
    pdfSlot.mount(makeHost());
    pdfSlot.beginRoute({ name: 'work', hash: '#/works/pdf-slot' });
    let pdfSlotDisposes = 0;
    const pdfSlotValue = { id: 'slot' };
    const pdfSlotResult = pdfSlot.registerResource(pdfSlot.resourceTicket(), {
        kind: 'pdf',
        value: pdfSlotValue,
        suspendable: true,
        dispose: function () { pdfSlotDisposes += 1; },
    });
    assertEq('registerResource pdf attaches', pdfSlotResult, 'attached');
    assert('getResource pdf reads the registry slot', pdfSlot.getResource('pdf') === pdfSlotValue);
    assert('readResource pdf reads the same slot', pdfSlot.readResource('pdf') === pdfSlotValue);
    assert('registered pdf skips the legacy map', !pdfSlot.resources.has('pdf'));
    pdfSlot.clearResource('pdf');
    assertEq('clearResource pdf disposes the registry slot once', pdfSlotDisposes, 1);
    assertEq('clearResource pdf clears getResource', pdfSlot.getResource('pdf'), undefined);
    assertEq('clearResource pdf clears the registry read', pdfSlot.readResource('pdf'), undefined);
    assert('clearResource pdf leaves no legacy entry', !pdfSlot.resources.has('pdf'));

    let refusedPdf = null;
    try {
        pdfSlot.setResource('pdf', { id: 'via-set-pdf' });
    } catch (err) {
        refusedPdf = err;
    }
    assert('setResource refuses the pdf registry kind', refusedPdf instanceof TypeError);
    assertEq('refused setResource pdf installs nothing', pdfSlot.getResource('pdf'), undefined);
    assert('refused setResource pdf leaves no map entry', !pdfSlot.resources.has('pdf'));
    let replacedDisposes = 0;
    pdfSlot.registerResource(pdfSlot.resourceTicket(), {
        kind: 'pdf',
        value: { id: 'first' },
        suspendable: true,
        dispose: function () { replacedDisposes += 1; },
    });
    let nextDisposes = 0;
    pdfSlot.registerResource(pdfSlot.resourceTicket(), {
        kind: 'pdf',
        value: { id: 'via-register' },
        suspendable: true,
        dispose: function () { nextDisposes += 1; },
    });
    assertEq('registerResource replaces the pdf once', replacedDisposes, 1);
    assertEq('replacement disposer has not run', nextDisposes, 0);
    assertEq('getResource follows the replacement', pdfSlot.getResource('pdf').id, 'via-register');
    const staleTicket = pdfSlot.resourceTicket();
    pdfSlot.unmount('park');
    let rejectedPdfDisposes = 0;
    const rejected = pdfSlot.registerResource(staleTicket, {
        kind: 'pdf',
        value: { id: 'after-park' },
        suspendable: true,
        dispose: function () { rejectedPdfDisposes += 1; },
    });
    assertEq('a pre-park ticket is rejected after cold park', rejected, 'rejected');
    assertEq('rejected pdf does not attach', pdfSlot.getResource('pdf'), undefined);
    assertEq('rejected pdf does not run its disposer', rejectedPdfDisposes, 0);
    assertEq('cold park disposes the registered pdf once', nextDisposes, 1);

    const warmPdf = prksEnsureTabContext('resource-pdf-warm-register');
    warmPdf.mount(makeHost());
    warmPdf.beginRoute({ name: 'work', hash: '#/works/warm-register' });
    assert('empty pdf owner can warm-suspend', warmPdf.suspend(makeHost()));
    let bareDisposes = 0;
    const barePdf = { id: 'already-suspended' };
    const bareResult = warmPdf.registerResource(warmPdf.resourceTicket(), {
        kind: 'pdf',
        value: barePdf,
        suspendable: true,
        dispose: function () { bareDisposes += 1; },
    });
    assertEq('warm-suspended pdf registration attaches', bareResult, 'attached');
    assert('warm-suspended pdf is readable', warmPdf.getResource('pdf') === barePdf);
    assertEq('warm-suspended pdf without a hook does not dispose', bareDisposes, 0);
    const hookedOwner = prksEnsureTabContext('resource-pdf-warm-hook');
    hookedOwner.mount(makeHost());
    hookedOwner.beginRoute({ name: 'work', hash: '#/works/warm-hook' });
    assert('hook owner warm-suspends', hookedOwner.suspend(makeHost()));
    let hookedSuspends = 0;
    let hookedResumes = 0;
    const hookedPdf = { id: 'hooked' };
    const hooked = hookedOwner.registerResource(hookedOwner.resourceTicket(), {
        kind: 'pdf',
        value: hookedPdf,
        suspendable: true,
        dispose: function () {},
        suspend: function () { hookedSuspends += 1; },
        resume: function () { hookedResumes += 1; },
    });
    assertEq('warm-suspended pdf with a hook attaches', hooked, 'attached');
    assertEq('warm-suspended pdf invokes suspend once when a hook exists', hookedSuspends, 1);
    assert('hooked pdf is readable while parked', hookedOwner.getResource('pdf') === hookedPdf);
    assert('hooked owner resumes', hookedOwner.resume(makeHost()));
    assertEq('resume invokes the pdf hook once', hookedResumes, 1);

    const stored = prksEnsureTabContext('resource-set');
    stored.mount(makeHost());
    stored.beginRoute({ name: 'research-graph', hash: '#/graph' });
    let refusedGraph = null;
    try {
        stored.setResource('researchGraph', { id: 'via-set' });
    } catch (err) {
        refusedGraph = err;
    }
    assert('setResource refuses the researchGraph registry kind', refusedGraph instanceof TypeError);
    assertEq('refused setResource researchGraph installs nothing', stored.getResource('researchGraph'), undefined);
    const hints = [{ id: 'c1' }];
    assert('setResource returns an ordinary value', stored.setResource('conceptHintList', hints) === hints);
    assert('ordinary values are stored as plain values', stored.resources.get('conceptHintList') === hints);
    stored.clearResource('conceptHintList');
    assert('clearResource drops an ordinary value', !stored.resources.has('conceptHintList'));
    stored.setResource('wikiWorkList', []);
    stored.unmount('park');
    assertEq('cold park clears ordinary values', stored.resources.size, 0);

    prksDestroyAllTabContexts();
}

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
