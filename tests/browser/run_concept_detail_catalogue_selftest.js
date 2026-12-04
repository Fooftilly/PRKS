#!/usr/bin/env node
'use strict';

/* Exercise the real app.js Concept detail helpers in isolation. Their
 * online catalogue read also rewarmed the list after domain invalidation.
 * Only a confidently offline detail without parent-set intent may skip it:
 * the acknowledged detail already names its parents and children.
 * These tests cover cache rewarming, pending overlays, named relationships,
 * Work references, stale-route checks and pending hierarchy names. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../frontend/js/app.js'), 'utf8');
const start = source.indexOf('function prksConceptDetailNeedsCatalogue(');
const end = source.indexOf('\n/**\n * Re-read this owner', start);
assert.ok(start > 0 && end > start, 'Concept detail functions must exist in app.js');
const helpers = source.slice(start, end);

const conceptOp = (operation, status = 'pending') => ({
    entity_type: 'concept', operation, status, entity_id: 'C-child',
    payload: { parent_ids: ['C-parent'] },
});

async function check(operations, catalogueExpected, options = {}) {
    const { offline = true, staleAfter = null } = options;
    // null simulates a missing hook, while other strings exercise unknown
    // states. Both must fail closed, retaining the normal catalogue read.
    const runtimeState = Object.hasOwn(options, 'runtimeState')
        ? options.runtimeState : (offline ? 'offline' : 'online');
    const readExpected = runtimeState !== 'offline' || catalogueExpected;
    const calls = [];
    const catalogue = [{ id: 'C-parent', name: 'Live Parent' }];
    const namedDetail = {
        id: 'C-child',
        parents: [{ id: 'C-old-parent', name: 'Original parent' }],
        children: [{ id: 'C-old-child', name: 'Original child' }],
    };
    const sandbox = {
        prksHydratePendingWorkMetadata: async () => { calls.push('hydrate'); },
        prksEffectiveConceptCatalogue: async ops => {
            assert.strictEqual(ops, operations);
            calls.push('catalogue');
            return catalogue;
        },
        prksEffectiveConceptDetail: (item, ops, rows) => {
            assert.strictEqual(ops, operations);
            assert.equal(item.id, 'C-child');
            assert.equal(rows.length, readExpected ? 1 : 0);
            calls.push('detail');
            return { ...item, catalogueCount: rows.length };
        },
        prksEffectiveWorkReferences: (kind, detail) => {
            assert.equal(kind, 'concept');
            calls.push('work-refs');
            return detail;
        },
    };
    if (runtimeState !== null) {
        sandbox.prksOfflineRuntimeState = () => runtimeState;
    }
    vm.createContext(sandbox);
    vm.runInContext(helpers, sandbox, { filename: 'app.js:ConceptDetailHelpers' });
    assert.equal(sandbox.prksConceptDetailNeedsCatalogue(operations), catalogueExpected);
    let checks = 0;
    const stale = () => {
        checks++;
        return staleAfter !== null && checks >= staleAfter;
    };
    const result = await sandbox.prksEffectiveConceptDetailView(
        namedDetail, operations, stale,
    );
    if (staleAfter !== null) {
        assert.equal(result, null);
        const expected = ['hydrate'];
        if (staleAfter > 1 && readExpected) expected.push('catalogue');
        assert.deepEqual(calls, expected);
    } else {
        assert.equal(result.id, 'C-child');
        assert.equal(result.parents[0].name, 'Original parent');
        assert.equal(result.children[0].name, 'Original child');
        assert.deepEqual(calls,
            readExpected
                ? ['hydrate', 'catalogue', 'detail', 'work-refs']
                : ['hydrate', 'detail', 'work-refs']);
    }
}

(async () => {
    // The common case has no hierarchy edit, and ordinary unsent identity,
    // description, create and deletion operations must preserve this fast path.
    await check([], false);
    await check(null, false);
    for (const op of [
        conceptOp('CREATE_CONCEPT'),
        conceptOp('SET_CONCEPT_FIELD'),
        conceptOp('SET_CONCEPT_IDENTITY'),
        conceptOp('DELETE_CONCEPT'),
        conceptOp('SET_CONCEPT_PARENTS', 'acknowledged'),
        { ...conceptOp('SET_CONCEPT_PARENTS'), entity_type: 'position' },
    ]) await check([op], false);
    // An unsettled hierarchy intent can name a parent/child that is not
    // present on the acknowledged Concept detail, so it must read the list.
    await check([conceptOp('SET_CONCEPT_PARENTS')], true);
    await check([conceptOp('SET_CONCEPT_PARENTS', 'conflict')], true);
    await check([conceptOp('SET_CONCEPT_PARENTS', 'syncing')], true);
    await check([conceptOp('SET_CONCEPT_PARENTS', 'failed')], true);
    await check([conceptOp('SET_CONCEPT_FIELD'), conceptOp('SET_CONCEPT_PARENTS')], true);
    // Online details must always rewarm concepts:index even without a
    // pending hierarchy op, after research-note and concept invalidations.
    await check([], false, { offline: false });
    await check([conceptOp('SET_CONCEPT_PARENTS', 'acknowledged')], false,
                { offline: false });
    await check([conceptOp('SET_CONCEPT_FIELD')], false, { offline: false });
    // Unavailable, transitional, and unexpected runtime states fail closed.
    // They must refresh the catalogue even without pending parent changes.
    await check([], false, { runtimeState: null }); // hook not installed
    await check([], false, { runtimeState: 'unavailable' });
    await check([], false, { runtimeState: 'connecting' });
    await check([], false, { runtimeState: 'online' });
    await check([conceptOp('SET_CONCEPT_FIELD')], false,
                { runtimeState: null });
    // A stale owner must not continue work after either await.
    await check([], false, { staleAfter: 1 });
    await check([conceptOp('SET_CONCEPT_PARENTS')], true, { staleAfter: 2 });
    await check([], false, { offline: false, staleAfter: 2 });
    await check([], false, { runtimeState: null, staleAfter: 2 });
    await check([], false, { runtimeState: 'unavailable', staleAfter: 1 });
    // The Concept detail route must opt into the existing guarded cache-first
    // reader only for this detail fetch. Its runtime still owns provenance,
    // domain invalidation and reconnect fencing; the route validates shape.
    const routeStart = source.indexOf("case 'concept-detail': {");
    const routeEnd = source.indexOf("case 'positions': {", routeStart);
    assert.ok(routeStart > 0 && routeEnd > routeStart);
    const conceptRoute = source.slice(routeStart, routeEnd);
    assert.match(conceptRoute, /prksOfflineDetailFetch\(/);
    assert.match(conceptRoute, /domain:\s*PRKS_CONCEPTS_DOMAIN/);
    assert.match(conceptRoute, /preferCacheWhenOffline:\s*true/);
    assert.match(conceptRoute, /prksIsConceptShape\(value, conceptId\)/);

    // The wrapper must pass the opt-in through untouched without enabling it
    // for ordinary callers. Use the actual function extracted from app.js.
    const detailStart = source.indexOf('async function prksOfflineDetailFetch(');
    const detailEnd = source.indexOf('\n/**\n * List counterpart', detailStart);
    assert.ok(detailStart > 0 && detailEnd > detailStart);
    const observed = [];
    const detailSandbox = {
        prksOfflineReadEntity: async (...args) => {
            observed.push(args);
            return { value: { id: args[1] }, source: 'cache', cachedAt: 1 };
        },
    };
    vm.createContext(detailSandbox);
    vm.runInContext(source.slice(detailStart, detailEnd), detailSandbox);
    await detailSandbox.prksOfflineDetailFetch(
        'concept', 'C-child', '/api/concepts/C-child', null,
        { domain: 'concepts', preferCacheWhenOffline: true });
    assert.equal(observed[0][3].preferCacheWhenOffline, true);
    assert.equal(observed[0][3].domain, 'concepts');
    await detailSandbox.prksOfflineDetailFetch(
        'concept', 'C-child', '/api/concepts/C-child', null,
        { domain: 'concepts' });
    assert.equal(observed[1][3].preferCacheWhenOffline, false,
        'default Concept reads must remain server-first');

    // A refused rename drops the shared Concept name overlay before any
    // mounted surface repaints, and a mounted Graph reloads from it.
    const refusedStart = source.indexOf('function initPrksRefusedRenameRepaint(');
    const refusedEnd = source.indexOf('/** Whether unsettled Concept parent edits', refusedStart);
    assert.ok(refusedStart > 0 && refusedEnd > refusedStart);
    const calls = [];
    let listener = null;
    const mounted = [
        { route: { name: 'research-graph' },
            getResource: kind => (kind === 'researchGraph'
                ? { reload: async () => { calls.push('graph'); return true; } } : null) },
        { route: { name: 'concepts', canonicalHash: '#/concepts' } },
        { route: { name: 'concept-detail', params: { conceptId: 'C-other' } } },
        { route: { name: 'people-groups', canonicalHash: '#/people/groups' } },
        { route: { name: 'person', canonicalHash: '#/people/P-1' },
            lastResolvedRoute: { name: 'person', canonicalHash: '#/people/P-1' },
            getEntity: () => ({ id: 'P-1', groups: [{ id: 'G-1', name: 'Taken' }, { id: 'G-2', name: 'Other' }] }) },
        { route: { name: 'people-role', canonicalHash: '#/people/role/author' } },
        { route: { name: 'person-group-detail', params: { groupId: 'G-child' } },
            getEntity: kind => (kind === 'personGroup' ? { id: 'G-child' } : null) },
    ];
    mounted.forEach(ctx => { ctx.lastResolvedRoute = ctx.lastResolvedRoute || ctx.route; });
    const refusedSandbox = {
        window: {},
        prksSync: { subscribe: fn => { listener = fn; } },
        prksRefusedRename: () => true,
        prksRefreshPendingConceptNames: async () => {
            await Promise.resolve();
            calls.push('names');
        },
        prksForEachMountedTabContext: fn => mounted.forEach(fn),
        prksRenderTabRoute: async (ctx, hash) => { calls.push('render ' + hash); },
        prksReloadConceptDetail: async () => { calls.push('detail'); },
        prksRerenderPersonGroupDetail: async (ctx, id) => { calls.push('group detail ' + id); },
        prksDurableOperationsOrNone: async () => [],
        prksEffectivePersonGroupCatalogue: async () => [{ id: 'G-1', name: 'Kept' }],
        renderPersonDetails: (ctx, person) => {
            calls.push('chips ' + person.groups.map(group => group.name).join(','));
        },
    };
    vm.createContext(refusedSandbox);
    vm.runInContext(source.slice(refusedStart, refusedEnd), refusedSandbox);
    refusedSandbox.initPrksRefusedRenameRepaint();
    listener({ refused: { operation: 'SET_CONCEPT_IDENTITY', entity_id: 'C-child' } });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.deepEqual(calls, ['names', 'graph', 'render #/concepts', 'detail'],
        'the overlay drops the refused name before the Graph, the index and every Concept detail repaint');
    calls.length = 0;
    listener({ refused: { operation: 'SET_PERSON_GROUP', entity_id: 'G-1' } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.deepEqual(calls,
        ['render #/people/groups', 'render #/people/role/author', 'group detail G-child', 'chips Kept,Other'],
        'a refused Group rename reprojects People indexes and every Group detail, repaints only the chip on a Person, and leaves Concepts and the Graph alone');

    // A Person chip repaint whose read began earlier never paints over a newer one.
    const person = mounted.find(ctx => ctx.route.name === 'person');
    let releaseOlder;
    const reads = [
        new Promise(resolve => { releaseOlder = () => resolve([{ id: 'G-1', name: 'Older' }]); }),
        Promise.resolve([{ id: 'G-1', name: 'Newer' }]),
    ];
    refusedSandbox.prksEffectivePersonGroupCatalogue = () => reads.shift();
    calls.length = 0;
    const older = refusedSandbox.prksRepaintPersonGroupChip(person, 'G-1');
    await refusedSandbox.prksRepaintPersonGroupChip(person, 'G-1');
    releaseOlder();
    await older;
    assert.deepEqual(calls, ['chips Newer,Other'], 'the older read gives way');

    // Another Group's newer repaint does not drop this Group's older one.
    let shown = { id: 'P-1', groups: [{ id: 'G-1', name: 'Taken' }, { id: 'G-2', name: 'Other' }] };
    const rendering = Object.assign({}, person, { getEntity: () => shown });
    refusedSandbox.renderPersonDetails = (ctx, next) => {
        shown = next;
        calls.push('chips ' + next.groups.map(group => group.name).join(','));
    };
    let releaseFirst;
    const groupReads = [
        new Promise(resolve => { releaseFirst = () => resolve([{ id: 'G-1', name: 'Kept' }]); }),
        Promise.resolve([{ id: 'G-2', name: 'Kept Other' }]),
    ];
    refusedSandbox.prksEffectivePersonGroupCatalogue = () => groupReads.shift();
    calls.length = 0;
    const first = refusedSandbox.prksRepaintPersonGroupChip(rendering, 'G-1');
    await refusedSandbox.prksRepaintPersonGroupChip(rendering, 'G-2');
    releaseFirst();
    await first;
    assert.deepEqual(calls, ['chips Taken,Kept Other', 'chips Kept,Kept Other'],
        'each Group orders its own repaints and keeps the other Group\'s repaint');

    // A newer read that finds the chip already right still outranks an older one.
    shown = { id: 'P-1', groups: [{ id: 'G-1', name: 'Kept' }] };
    let releaseStale;
    const staleReads = [
        new Promise(resolve => { releaseStale = () => resolve([{ id: 'G-1', name: 'Taken' }]); }),
        Promise.resolve([{ id: 'G-1', name: 'Kept' }]),
    ];
    refusedSandbox.prksEffectivePersonGroupCatalogue = () => staleReads.shift();
    calls.length = 0;
    const stale = refusedSandbox.prksRepaintPersonGroupChip(rendering, 'G-1');
    await refusedSandbox.prksRepaintPersonGroupChip(rendering, 'G-1');
    releaseStale();
    await stale;
    assert.deepEqual(calls, [], 'the older read does not repaint the refused name');
    refusedSandbox.renderPersonDetails = (ctx, next) => {
        calls.push('chips ' + next.groups.map(group => group.name).join(','));
    };

    // A read that outlives its route paints nothing on the route that replaced it.
    for (const replace of [
        ctx => { ctx.generation = 2; },
        ctx => { ctx.getEntity = () => ({ id: 'P-2', groups: [{ id: 'G-1', name: 'Newer' }] }); },
    ]) {
        const routeCtx = Object.assign({}, person, { generation: 1 });
        let releaseRead;
        refusedSandbox.prksEffectivePersonGroupCatalogue = () =>
            new Promise(resolve => { releaseRead = () => resolve([{ id: 'G-1', name: 'Kept' }]); });
        calls.length = 0;
        const late = refusedSandbox.prksRepaintPersonGroupChip(routeCtx, 'G-1');
        while (!releaseRead) await Promise.resolve();
        replace(routeCtx);
        releaseRead();
        await late;
        assert.deepEqual(calls, [], 'a replaced route keeps its own chips');
    }

    // A refusal during a route's reads repaints once that route paints.
    refusedSandbox.prksEffectivePersonGroupCatalogue = async () => [{ id: 'G-1', name: 'Kept' }];
    const refusal = { operation: 'SET_PERSON_GROUP', entity_id: 'G-1' };
    for (const [paintedGeneration, expected] of [[1, ['chips Kept,Other']], [2, []]]) {
        const loading = Object.assign({}, person, { generation: 1, lastResolvedRoute: null });
        calls.length = 0;
        refusedSandbox.prksRepaintRefusedRenameIn(loading, refusal);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.deepEqual(calls, [], 'nothing repaints a route still reading');
        loading.lastResolvedRoute = person.lastResolvedRoute;
        loading.generation = paintedGeneration;
        refusedSandbox.prksFlushDeferredRefusalRepaints(loading, paintedGeneration);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        assert.deepEqual(calls, expected, 'the painted route of the same generation repaints');
    }
    const loadingGroup = { route: { name: 'person-group-detail' }, lastResolvedRoute: null, generation: 3,
        getEntity: kind => (kind === 'personGroup' ? { id: 'G-child' } : null) };
    calls.length = 0;
    refusedSandbox.prksRepaintRefusedRenameIn(loadingGroup, refusal);
    assert.deepEqual(calls, [], 'a Group detail still reading waits');
    loadingGroup.lastResolvedRoute = loadingGroup.route;
    refusedSandbox.prksFlushDeferredRefusalRepaints(loadingGroup, 3);
    assert.deepEqual(calls, ['group detail G-child'], 'and repaints once it has painted');
    assert.match(source, /\n    prksFlushDeferredRefusalRepaints\(ctx, generation\);\n\}\n\nwindow\.prksRenderTabRoute/);

    // Overlapping reloads: one that gives up does not stop an older one, and
    // an older read never paints over a newer one that painted.
    const reloadStart = source.indexOf('/* A reload whose reads began earlier');
    const reloadEnd = source.indexOf('const PRKS_LS_FORCE_MOBILE', reloadStart);
    assert.ok(reloadStart > 0 && reloadEnd > reloadStart);
    function reloadHarness() {
        const opsQueue = [];
        const reads = [];
        const painted = [];
        const sandbox = {
            PRKS_CONCEPTS_DOMAIN: 'concepts',
            prksDurableOperationsOrNone: async () => opsQueue.shift() || [],
            prksPendingConceptDeletions: ops => new Set(ops.filter(op => op.deleted).map(op => op.entity_id)),
            prksPendingConceptCreates: () => [],
            prksOfflineDetailFetch: () => new Promise(resolve => reads.push(resolve)),
            prksIsConceptShape: () => true,
            prksResolveOfflineConcept: read => ({ concept: read.value }),
            prksEffectiveConceptDetailView: async concept => concept,
            prksPresentVueRoute: (_ctx, _root, _name, props) => painted.push(props.concept.name),
        };
        vm.createContext(sandbox);
        vm.runInContext(source.slice(reloadStart, reloadEnd), sandbox);
        const ctx = {
            generation: 1,
            isCurrent: () => true,
            lastResolvedRoute: { name: 'concept-detail', params: { conceptId: 'C' } },
            root: { isConnected: true },
            setEntity: () => {},
        };
        return { sandbox, ctx, opsQueue, reads, painted };
    }
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    {
        const h = reloadHarness();
        h.opsQueue.push([], [{ entity_id: 'C', deleted: true }]);
        const older = h.sandbox.prksReloadConceptDetail(h.ctx);
        await settle();
        assert.equal(await h.sandbox.prksReloadConceptDetail(h.ctx), false);
        h.reads[0]({ value: { id: 'C', name: 'Kept' } });
        assert.equal(await older, true, 'a newer reload that gave up does not stop an older one');
        assert.deepEqual(h.painted, ['Kept']);
    }
    {
        const h = reloadHarness();
        const older = h.sandbox.prksReloadConceptDetail(h.ctx);
        await settle();
        const newer = h.sandbox.prksReloadConceptDetail(h.ctx);
        await settle();
        h.reads[1]({ value: { id: 'C', name: 'Newer' } });
        assert.equal(await newer, true);
        h.reads[0]({ value: { id: 'C', name: 'Older' } });
        assert.equal(await older, false, 'an older read does not paint over a newer one');
        assert.deepEqual(h.painted, ['Newer']);
    }

    console.log('concept detail catalogue fast-path checks passed');
})().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
