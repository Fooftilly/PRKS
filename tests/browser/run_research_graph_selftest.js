#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');
const vm = require('vm');

require(path.join(__dirname, '..', '..', 'frontend', 'js', 'i18n.js'));
const ownerResource = require(path.join(__dirname, '..', '..', 'frontend', 'js', 'owner-resource.js'));

function record(rows, name, ok, detail) {
    rows.push({ name: name, ok: !!ok, detail: detail || '' });
}

function assertEq(rows, name, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want) || got === want;
    record(rows, name, ok, ok ? '' : 'got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want));
}

function assert(rows, name, cond, detail) {
    record(rows, name, !!cond, detail);
}

const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'frontend', 'js', 'components', 'research-graph.js'),
    'utf8'
);

const navigated = [];
const fakeElements = [];
let liveInstances = 0;

function fakeElement(data) {
    const id = data && data.id;
    return {
        length: 1,
        empty: function () {
            return false;
        },
        id: function () {
            return id;
        },
        style: function () {
            return this;
        },
        select: function () {},
        unselect: function () {},
        addClass: function () {},
        removeClass: function () {},
        selected: function () {
            return false;
        },
        source: function () {
            return { id: function () { return data && data.source; } };
        },
        target: function () {
            return { id: function () { return data && data.target; } };
        },
    };
}

function fakeCollection(items) {
    const arr = (items || []).map(function (item) {
        if (item && typeof item.id === 'function') return item;
        return fakeElement(item);
    });
    return {
        length: arr.length,
        empty: function () {
            return !arr.length;
        },
        forEach: function (fn) {
            arr.forEach(fn);
        },
        filter: function (fn) {
            return fakeCollection(arr.filter(fn));
        },
        map: function (fn) {
            return arr.map(fn);
        },
        unselect: function () {},
        id: function () {
            return arr[0] ? arr[0].id() : '';
        },
        select: function () {
            arr.forEach(function (el) {
                el.select();
            });
        },
        addClass: function () {},
        removeClass: function () {},
        style: function () {},
        source: function () {
            return arr[0] ? arr[0].source() : { id: function () { return ''; } };
        },
        target: function () {
            return arr[0] ? arr[0].target() : { id: function () { return ''; } };
        },
        selected: function () {
            return false;
        },
    };
}

function fakeCytoscape(opts) {
    liveInstances += 1;
    const nodes = (opts.elements || []).filter((e) => e.group === 'nodes');
    const edges = (opts.elements || []).filter((e) => e.group === 'edges');
    const cy = {
        destroyed: false,
        _handlers: 0,
        destroy: function () {
            this.destroyed = true;
            liveInstances -= 1;
        },
        add: function () {},
        collection: function () {
            const part = {
                merge: function () { return part; },
                edgesWith: function () { return part; },
                filter: function () { return part; },
                layout: function () { return { run: function () {} }; },
            };
            return part;
        },
        on: function () {
            this._handlers += 1;
        },
        batch: function (fn) {
            fn();
        },
        zoom: function () { return 1; },
        style: function () { return { update: function () {} }; },
        nodes: function (selector) {
            return fakeCollection(selector ? [] : nodes.map((n) => ({ id: n.data.id })));
        },
        edges: function () {
            return fakeCollection(edges.map((e) => ({ id: e.data.id, source: e.data.source, target: e.data.target })));
        },
        elements: function () {
            return fakeCollection([]);
        },
        getElementById: function (id) {
            const hit = nodes.find((n) => n.data.id === id) || edges.find((e) => e.data.id === id);
            const found = fakeCollection(hit ? [{ id: id }] : []);
            found.remove = function () {};
            let place = { x: 0, y: 0 };
            found.position = function (to) { return to ? (place = to) : place; };
            if (!hit) return found;
            found.closedNeighborhood = function () {
                return { filter: function () { return this; }, boundingBox: function () { return { x1: 0, y1: 0, x2: 28, y2: 28, w: 28, h: 28 }; } };
            };
            found.select = function () {
                cy._selected = id;
            };
            return found;
        },
        animate: function () { this._moved = 'animated'; },
        stop: function () {},
        viewport: function () { this._moved = 'at once'; },
        fit: function () {},
        width: function () { return 700; },
        height: function () { return 500; },
        resize: function () {
            this._resizes = (this._resizes || 0) + 1;
        },
    };
    fakeElements.push(cy);
    return cy;
}

function attachRegistry(ctx) {
    const token = {};
    if (typeof ctx.generation !== 'number') ctx.generation = 1;
    if (typeof ctx.destroyed !== 'boolean') ctx.destroyed = false;
    let resourceEpoch = 0;
    const host = {
        ownerId: String(ctx.tabId || ''),
        ownerToken: token,
        generation: function () { return ctx.generation; },
        alive: function () { return !ctx.destroyed; },
        epoch: function () { return resourceEpoch; },
        advanceEpoch: function () { resourceEpoch += 1; },
    };
    ctx.ownerToken = token;
    ctx.resourceRegistry = ownerResource.createOwnerResourceRegistry(host);
    ctx.resourceTicket = function (generation) {
        return ownerResource.resourceTicket(host, generation);
    };
    ctx.readResource = function (kind) {
        return ctx.resourceRegistry.get(kind);
    };
    ctx.getResource = function (name) {
        if (String(name) === 'researchGraph') return ctx.resourceRegistry.get('researchGraph');
        return undefined;
    };
    ctx.clearResource = function (name) {
        if (String(name) === 'researchGraph') ctx.resourceRegistry.dispose('researchGraph');
    };
    ctx.beginRoute = function () {
        ctx.resourceRegistry.releaseAll();
        ctx.generation += 1;
        return ctx.generation;
    };
    ctx.warmSuspend = function () {
        ctx.resourceRegistry.warmSuspend();
    };
    ctx.resumeOwner = function () {
        ctx.resourceRegistry.resume();
    };
    ctx.releaseOwner = function () {
        ctx.resourceRegistry.releaseAll();
        ctx.destroyed = true;
    };
    return ctx;
}

const _mockCtx = attachRegistry({
    tabId: 'mock-tab',
    mounted: true,
    destroyed: false,
    domId: function (local) { return 'prks-tab-mock-tab-' + local; },
    query: function () { return null; },
});

const pendingFrames = new Map();
const resizeObservers = [];
let nextFrameId = 1;

const sandbox = {
    prksI18n: globalThis.prksI18n,
    window: {},
    global: {},
    module: { exports: {} },
    cytoscape: fakeCytoscape,
    requestAnimationFrame: function (fn) {
        const id = nextFrameId++;
        pendingFrames.set(id, fn);
        return id;
    },
    cancelAnimationFrame: function (id) {
        pendingFrames.delete(id);
    },
    ResizeObserver: function (callback) {
        const obs = {
            callback: callback,
            target: null,
            disconnected: false,
            observe: function (el) {
                obs.target = el;
                obs.disconnected = false;
            },
            disconnect: function () {
                obs.disconnected = true;
                obs.target = null;
            },
        };
        resizeObservers.push(obs);
        return obs;
    },
    prksNavigate: function (hash) {
        navigated.push(hash);
    },
    prksEscapeHtml: function (s) {
        return String(s == null ? '' : s);
    },
    prksGetFocusedTabContext: function () {
        return _mockCtx;
    },
    fetchResearchGraph: async function () {
        return fixture;
    },
    CustomEvent: function (type, init) {
        this.type = type;
        this.detail = init ? init.detail : null;
    },
    console: console,
};
sandbox.window = sandbox;
sandbox.global = sandbox;
sandbox.root = sandbox;

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'js', 'research-links.js'), 'utf8'), sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'js', 'research-graph-layout.js'), 'utf8'), sandbox);
vm.runInContext(src, sandbox);

const g = sandbox.module.exports;

const fixture = {
    nodes: [
        {
            id: 'concept:C-1',
            record_id: 'C-1',
            type: 'concept',
            label: 'Culture Industry',
            route: '#/concepts/C-1',
        },
        {
            id: 'position:P-1',
            record_id: 'P-1',
            type: 'position',
            label: 'Standardization thesis',
            route: '#/positions/P-1',
        },
        {
            id: 'argument:A-1',
            record_id: 'A-1',
            type: 'argument',
            kind: 'argument',
            label: 'Standardization argument',
            route: '#/arguments/A-1',
        },
        {
            id: 'work:W-1',
            record_id: 'W-1',
            type: 'work',
            label: 'Dialectic of Enlightenment',
            route: '#/works/W-1',
            doc_type: 'book',
        },
        {
            id: 'person:P-123',
            record_id: 'P-123',
            type: 'person',
            label: 'Max Horkheimer',
            route: '#/people/P-123',
        },
    ],
    edges: [
        {
            id: 'argument_position:argument:A-1>position:P-1',
            type: 'argument_position',
            source: 'argument:A-1',
            target: 'position:P-1',
            verdict_id: 'supports',
            verdict_label: 'Supports',
        },
        {
            id: 'argument_source:argument:A-1>work:W-1',
            type: 'argument_source',
            source: 'argument:A-1',
            target: 'work:W-1',
            pages: '12-14',
        },
        {
            id: 'mentions_concept:work:W-1>concept:C-1',
            type: 'mentions_concept',
            source: 'work:W-1',
            target: 'concept:C-1',
            count: 3,
        },
        {
            id: 'work_author:person:P-123>work:W-1',
            type: 'work_author',
            source: 'person:P-123',
            target: 'work:W-1',
        },
    ],
    meta: { derived_note_edges_available: true, people_included: true },
};

const rows = [];
const els = g.toCytoscapeElements(fixture);
const nodeEl = els.find((e) => e.data.id === 'concept:C-1');
const stanceCheck = g.nodeClasses({ type: 'argument', kind: 'stance' });
const sourceEdge = els.find((e) => e.data.type === 'argument_source');
const mentionEdge = els.find((e) => e.data.type === 'mentions_concept');
assert(rows, 'node class mapping', nodeEl && nodeEl.classes.indexOf('graph-node--concept') >= 0);
assert(rows, 'stance marker class', stanceCheck.indexOf('graph-node--stance') >= 0);
assert(rows, 'source edge class', sourceEdge && sourceEdge.classes.indexOf('graph-edge--source') >= 0);
assert(rows, 'mention edge class', mentionEdge && mentionEdge.classes.indexOf('graph-edge--mentions') >= 0);
assertEq(rows, 'verdict label', sourceEdge.data.pages, '12-14');
assertEq(
    rows,
    'mention inspector label',
    g.inspectorLabelForEdge(fixture.edges[2]),
    'Mentioned in research notes'
);
assertEq(
    rows,
    'mention canvas label',
    g.canvasLabelForEdge(fixture.edges[2]),
    'Note mention ×3'
);
assertEq(rows, 'source display label', g.displayLabelForEdge(fixture.edges[1]), 'Made/taken in');
assertEq(rows, 'source canvas label', g.canvasLabelForEdge(fixture.edges[1]), 'Source');
assertEq(rows, 'verdict display label', g.displayLabelForEdge(fixture.edges[0]), 'Supports');
assertEq(rows, 'concept route', nodeEl.data.route, '#/concepts/C-1');
assert(rows, 'source vs mention distinct classes', sourceEdge.classes !== mentionEdge.classes);

const allOn = g.defaultGraphFilters();
allOn.people = true;
const vis = g.visibleGraph(fixture, allOn);
assertEq(rows, 'all nodes visible', vis.nodes.length, 5);
const noWorks = Object.assign({}, allOn, { works: false });
const hidden = g.visibleGraph(fixture, noWorks);
assert(
    rows,
    'works hidden',
    hidden.nodes.every((n) => n.type !== 'work')
);
assert(
    rows,
    'work edges hidden',
    hidden.edges.every((e) => e.source.indexOf('work:') !== 0 && e.target.indexOf('work:') !== 0)
);
const again = g.visibleGraph(fixture, allOn);
assertEq(rows, 'works restored from model', again.nodes.length, 5);
assertEq(rows, 'fixture nodes unchanged', fixture.nodes.length, 5);

const hits = g.findNodesByLabel(fixture, 'culture');
assertEq(rows, 'find culture', hits.length, 1);
assertEq(rows, 'find culture id', hits[0].id, 'concept:C-1');
assertEq(rows, 'find ignores accents', g.findNodesByLabel({ nodes: [{ label: 'Čulno iskustvo' }] }, 'culno').length, 1);
assertEq(rows, 'find lists the name spelled as typed first',
    g.findNodesByLabel({ nodes: [{ label: 'Skola' }, { label: 'Škola' }] }, 'škola')[0].label, 'Škola');
assertEq(rows, 'find puts the exact name first, then names that start with the text',
    g.findNodesByLabel({ nodes: ['Dennett on qualia', 'Qualia inverted', 'Qualiá'].map((label) => ({ label })) }, 'qualia')
        .map((node) => node.label).join(', '), 'Qualiá, Qualia inverted, Dennett on qualia');
assertEq(rows, 'find takes the words in any order', g.findNodesByLabel({ nodes: [{ label: 'Ђорђе Balašević' }] }, 'Balašević, Djordje').length, 1);
const none = g.findNodesByLabel(fixture, 'zzzz-no-match');
assertEq(rows, 'find no match', none.length, 0);

{
    const layer = {
        nodes: [
            { id: 'project:RP-1', record_id: 'RP-1', type: 'project', label: 'Late style', route: '#/projects/RP-1', state: 'active' },
            { id: 'concept:C-1', record_id: 'C-1', type: 'concept', label: 'Culture Industry', route: '#/concepts/C-1' },
        ],
        edges: [{ id: 'project_link:project:RP-1>concept:C-1', type: 'project_link', source: 'project:RP-1',
            target: 'concept:C-1', roles: ['contrary', 'supports'], count: 3 }],
        meta: { node_count: 2, edge_count: 1 },
    };
    const merged = g.prksWithProjectsGraphLayer(fixture, layer);
    const project = g.inspectorModel(merged, 'project:RP-1');
    assertEq(rows, 'project inspector type', project.typeLabel, 'Research Project');
    assertEq(rows, 'project inspector open', project.openLabel, 'Open Research Project');
    assert(rows, 'project inspector counts its records',
        project.stats.some((s) => s.label === 'Linked records' && s.value === 1));
    const linked = project.lists.find((list) => list.title === 'Linked records');
    assertEq(rows, 'project inspector names the roles', linked.items[0].hint, 'Contrary, Supports');
    const concept = g.inspectorModel(merged, 'concept:C-1');
    assert(rows, 'a record lists its Research Projects',
        concept.lists.some((list) => list.title === 'Research Projects' && list.items[0].label === 'Late style'));
    const edge = g.inspectorEdgeModel(merged, 'project_link:project:RP-1>concept:C-1');
    assertEq(rows, 'project edge relation', edge.relation, 'Linked in Research Project');
    assert(rows, 'project edge stats',
        edge.stats.some((s) => s.label === 'Roles' && s.value === 'Contrary, Supports') &&
        edge.stats.some((s) => s.label === 'Links' && s.value === 3));
    const el = g.toCytoscapeElements(merged).find((item) => item.data.id === 'project:RP-1');
    assertEq(rows, 'project node class', el.classes, 'graph-node graph-node--project');
}

{
    const cited = g.inspectorModel({
        nodes: [
            { id: 'work:W-7', type: 'work', label: 'Cited' },
            { id: 'argument:A-7', type: 'argument', label: 'Uses it' },
        ],
        edges: [{ id: 'cites', type: 'argument_source', source: 'argument:A-7', target: 'work:W-7' }],
    }, 'work:W-7');
    assert(rows, 'a Work counts the Arguments that cite it',
        cited.stats.some((s) => s.label === 'Research connections' && s.value === 1));
    assert(rows, 'a Work lists the Arguments that cite it',
        cited.lists.length === 1 && cited.lists[0].title === 'Cited by' && cited.lists[0].items[0].id === 'argument:A-7');
}

const insp = g.inspectorModel(fixture, 'concept:C-1');
assertEq(rows, 'inspector type', insp.typeLabel, 'Concept');
assertEq(rows, 'inspector label', insp.label, 'Culture Industry');
assertEq(rows, 'inspector open', insp.openLabel, 'Open Concept');
assert(
    rows,
    'inspector note-linked works',
    insp.stats.some((s) => s.label === 'Note-linked works' && s.value === 1)
);

assert(
    rows,
    'a selected node labels its own edges',
    g.edgeShouldShowCanvasLabel(mentionEdge.data.id, {
        selectedNodeEdgeIds: g.selectionContextIds(fixture, 'work:W-1', '').edgeIds,
        selectedEdgeId: '',
        hoverEdgeId: '',
    }) === true
);
assert(
    rows,
    'a selected node does not label the other edges',
    g.edgeShouldShowCanvasLabel(mentionEdge.data.id, {
        selectedNodeEdgeIds: g.selectionContextIds(fixture, 'position:P-1', '').edgeIds,
        selectedEdgeId: '',
        hoverEdgeId: '',
    }) === false
);
assert(
    rows,
    'hovered edge shows canvas label',
    g.edgeShouldShowCanvasLabel(mentionEdge.data.id, {
        selectedNodeEdgeIds: {},
        selectedEdgeId: '',
        hoverEdgeId: mentionEdge.data.id,
    }) === true
);
assert(
    rows,
    'selected edge shows canvas label',
    g.edgeShouldShowCanvasLabel(mentionEdge.data.id, {
        selectedNodeEdgeIds: {},
        selectedEdgeId: mentionEdge.data.id,
        hoverEdgeId: '',
    }) === true
);
const ctx = g.selectionContextIds(fixture, 'work:W-1', '');
assert(rows, 'work context includes concept', !!ctx.nodeIds['concept:C-1']);
assert(rows, 'work context includes mention edge', !!ctx.edgeIds[mentionEdge.data.id]);
assert(rows, 'work context dims unrelated position', !ctx.nodeIds['position:P-1']);
const edgeInsp = g.inspectorEdgeModel(fixture, mentionEdge.data.id);
assertEq(rows, 'edge inspector relation', edgeInsp && edgeInsp.relation, 'Mentioned in research notes');
assertEq(rows, 'edge inspector source', edgeInsp && edgeInsp.source && edgeInsp.source.id, 'work:W-1');
assertEq(rows, 'edge inspector target', edgeInsp && edgeInsp.target && edgeInsp.target.id, 'concept:C-1');
const styles = g.cytoscapeStyle();
const edgeBase = styles.find((s) => s.selector === 'edge');
assertEq(rows, 'edge labels do not autorotate', edgeBase && edgeBase.style['text-rotation'], 'none');
assert(
    rows,
    'label-on uses canvasLabel',
    styles.some((s) => s.selector === 'edge.graph-edge--label-on' && s.style.label === 'data(canvasLabel)')
);

// Use the pinned Cytoscape parser, not only the fake runtime, to catch
// unsupported CSS colors in the final computed selected-node stylesheet.
const actualCytoscape = require(path.join(__dirname, '..', '..', 'frontend', 'vendor', 'cytoscape', 'cytoscape.min.js'));
for (const theme of [
    { name: 'light', accent: '#6d6cf7', surface: '#f8fafc', percent: '12%' },
    { name: 'dark', accent: '#818cf8', surface: '#1f2937', percent: '16%' },
]) {
    sandbox.document = { documentElement: {} };
    sandbox.getComputedStyle = function () {
        const tokens = {
            '--accent': theme.accent,
            '--surface': theme.surface,
            '--surface-selected': 'color-mix(in srgb, ' + theme.accent + ' ' + theme.percent + ', ' + theme.surface + ')',
            '--status-progress-border': '#ca8a04',
        };
        return { getPropertyValue: function (name) { return tokens[name] || ''; } };
    };
    const palette = g.cytoscapeStyle();
    const selection = palette.find((rule) => rule.selector === 'node:selected, node.graph-node--selected');
    assert(rows, theme.name + ' selected palette exists', !!selection);
    assert(rows, theme.name + ' preserves the type border', !Object.prototype.hasOwnProperty.call(selection.style, 'border-color'));
    assertEq(rows, theme.name + ' selected fill is an ordinary Cytoscape color', selection.style['background-color'], theme.accent);
    assert(rows, theme.name + ' selected fill is visible', selection.style['background-opacity'] > 0);
    assert(rows, theme.name + ' accent halo is visible', selection.style['underlay-opacity'] > 0 && selection.style['underlay-padding'] > 0);
    assert(rows, theme.name + ' no CSS color-mix passes to Cytoscape',
        !palette.some((rule) => Object.values(rule.style).some((value) =>
            typeof value === 'string' && value.includes('color-mix('))));

    const warnings = [];
    const oldWarn = console.warn;
    let cy = null;
    try {
        console.warn = function () { warnings.push(Array.from(arguments).join(' ')); };
        cy = actualCytoscape({
            headless: true,
            styleEnabled: true,
            layout: { name: 'preset' },
            style: palette,
            elements: [
                { data: { id: 'regular', label: 'Ordinary Argument' }, classes: 'graph-node--argument' },
                { data: { id: 'selected', label: 'Selected Argument' },
                    classes: 'graph-node--argument graph-node--selected' },
            ],
        });
        const ordinary = cy.getElementById('regular');
        const selected = cy.getElementById('selected');
        assertEq(rows, theme.name + ' selected Argument retains type border',
            selected.style('border-color'), ordinary.style('border-color'));
        assertEq(rows, theme.name + ' selected Argument keeps amber type',
            selected.style('border-color'), 'rgb(202,138,4)');
        assert(rows, theme.name + ' selected background differs from unselected',
            selected.style('background-color') !== ordinary.style('background-color'));
        assert(rows, theme.name + ' selected border is thicker',
            parseFloat(selected.style('border-width')) > parseFloat(ordinary.style('border-width')));
        assert(rows, theme.name + ' renderer sees a filled selection',
            parseFloat(selected.style('background-opacity')) > 0);
        assert(rows, theme.name + ' renderer sees a selected halo',
            parseFloat(selected.style('underlay-opacity')) > 0);
    } finally {
        if (cy) cy.destroy();
        console.warn = oldWarn;
    }
    assert(rows, theme.name + ' selection emits no invalid-style warnings',
        !warnings.some((warning) => /invalid|color-mix/i.test(warning)), warnings.join('; '));
}
delete sandbox.document;
delete sandbox.getComputedStyle;

g.openSelectedRecord(fixture.nodes[0]);
assertEq(rows, 'open concept navigates', navigated[navigated.length - 1], '#/concepts/C-1');
g.openSelectedRecord(fixture.nodes[1]);
assertEq(rows, 'open position navigates', navigated[navigated.length - 1], '#/positions/P-1');
g.openSelectedRecord(fixture.nodes[2]);
assertEq(rows, 'open argument navigates', navigated[navigated.length - 1], '#/arguments/A-1');

sandbox.destroyResearchGraph();
sandbox.destroyResearchGraph();
assertEq(rows, 'destroy is idempotent', sandbox.__prksResearchGraphLiveCount || 0, 0);

function makeGraphHost() {
    let bound = 0;
    function track(el) {
        el._on = {};
        el.addEventListener = function (type, fn) {
            bound += 1;
            el._on[type] = fn;
        };
        el.removeEventListener = function () { bound = Math.max(0, bound - 1); };
    }
    const peopleBox = {
        checked: false,
        getAttribute: function (name) {
            return name === 'data-graph-filter' ? 'people' : null;
        },
    };
    track(peopleBox);
    const conceptsBox = {
        checked: true,
        getAttribute: function (name) {
            return name === 'data-graph-filter' ? 'concepts' : null;
        },
    };
    track(conceptsBox);
    const inspector = { innerHTML: '' };
    const status = { textContent: '', hidden: true };
    const empty = { hidden: true };
    const summary = { hidden: true, textContent: '' };
    const canvas = { id: 'prks-graph-canvas' };
    const findResults = { innerHTML: '', hidden: true };
    const graphRoot = {
        querySelector: function (sel) {
            if (sel === '#prks-graph-find' || sel === '[data-prks-role="graph-find"]') {
                if (!graphRoot._find) {
                    graphRoot._find = { value: '' };
                    track(graphRoot._find);
                }
                return graphRoot._find;
            }
            if (sel === '#prks-graph-find-results' || sel === '[data-prks-role="graph-find-results"]') {
                return findResults;
            }
            if (sel === '#prks-graph-inspector') return inspector;
            if (sel === '[data-prks-role="graph-summary"]') return summary;
            if (sel === '[data-prks-role="graph-status"]') return status;
            if (sel === '#prks-graph-canvas' || sel === '[data-prks-role="graph-canvas"]') return canvas;
            if (sel === '[data-graph-filter="people"]') return peopleBox;
            if (sel === '[data-graph-filter="concepts"]') return conceptsBox;
            return null;
        },
        querySelectorAll: function (sel) {
            if (sel === '[data-graph-filter]') return [peopleBox, conceptsBox];
            return [];
        },
        parentNode: null,
    };
    track(graphRoot);
    graphRoot.dispatchEvent = function (event) {
        if (event.type === 'prks-connections') graphRoot._connections = event.detail;
        return true;
    };
    const host = {
        innerHTML: '',
        hasAttribute: function (name) {
            return name === 'data-prks-research-graph';
        },
        getAttribute: function (name) {
            return name === 'data-prks-research-graph' ? '' : null;
        },
        querySelector: function (sel) {
            if (sel === '.research-graph') return graphRoot;
            if (sel === '#prks-graph-canvas' || sel === '[data-prks-role="graph-canvas"]') return canvas;
            return graphRoot.querySelector(sel);
        },
        querySelectorAll: function (sel) {
            return graphRoot.querySelectorAll(sel);
        },
        _peopleBox: peopleBox,
        _inspector: inspector,
        _status: status,
        _findResults: findResults,
        _find: function () { return graphRoot.querySelector('[data-prks-role="graph-find"]'); },
        _bound: function () { return bound; },
        _connections: function () { return graphRoot._connections; },
    };
    graphRoot.parentNode = host;
    return host;
}

function makeCtx(tabId) {
    return attachRegistry({
        tabId: tabId,
        domId: function (local) {
            return 'prks-tab-' + tabId + '-' + local;
        },
        query: function () {
            return null;
        },
    });
}

(async function () {
    const lone = g.focusViewport({ x1: 90, y1: 90, x2: 110, y2: 110, w: 20, h: 20 }, 700, 500);
    assertEq(rows, 'focus shows one node at its normal size, in the middle', JSON.stringify(lone), '{"zoom":1,"pan":{"x":250,"y":150}}');
    const wide = g.focusViewport({ x1: -540, y1: -100, x2: 540, y2: 100, w: 1080, h: 200 }, 700, 500);
    assertEq(rows, 'focus shows every neighbour inside the padding',
        JSON.stringify([wide.zoom, wide.pan.x - 540 * wide.zoom, wide.pan.x + 540 * wide.zoom]), '[0.5,80,620]');
    const huge = g.focusViewport({ x1: 0, y1: 0, x2: 20000, y2: 100, w: 20000, h: 100 }, 700, 500);
    assertEq(rows, 'a map that is too large shows its middle at the smallest zoom', JSON.stringify([huge.zoom, huge.pan.x]), '[0.15,-1150]');
    assertEq(rows, 'person focus requires people', g.peopleRequiredForFocus('person:P-123'), true);
    assertEq(rows, 'concept focus does not require people', g.peopleRequiredForFocus('concept:C-1'), false);
    assertEq(rows, 'empty focus does not require people', g.peopleRequiredForFocus(''), false);

    const fetchCalls = [];
    let fetchImpl = async function (_opts) {
        return fixture;
    };
    sandbox.fetchResearchGraph = async function (opts) {
        fetchCalls.push(opts || {});
        return fetchImpl(opts);
    };

    const personHost = makeGraphHost();
    await g.renderResearchGraph(personHost, { focus: 'person:P-123' });
    assert(
        rows,
        'person focus initial request includes people',
        fetchCalls[0] && fetchCalls[0].people === true
    );
    assertEq(rows, 'person focus selects person node', g.getSelectedGraphNodeId(), 'person:P-123');
    assertEq(rows, 'person focus checks People filter', personHost._peopleBox.checked, true);
    assertEq(rows, 'People a person focus turns on is no changed filter', personHost._connections().changes, 0);
    assertEq(
        rows,
        'person focus reports inspector selection',
        g.prksResearchGraphHasInspectorSelection(),
        true
    );
    assert(
        rows,
        'person inspector renders clear-selection control',
        String(personHost._inspector.innerHTML).indexOf('data-graph-clear-selection') >= 0
    );
    g.clearGraphSelection();
    assertEq(rows, 'clear selection empties inspector', personHost._inspector.innerHTML, '');
    assertEq(
        rows,
        'clear selection reports no inspector selection',
        g.prksResearchGraphHasInspectorSelection(),
        false
    );

    for (const [name, nodes, empty, summary] of [
        ['empty', [], true, ''],
        ['sparse', [fixture.nodes[0]], false, 'Visible records: 1. Relationships: 0.'],
        ['filtered', [{ ...fixture.nodes[0], via_projects: true }], false, 'No records match the current graph filters.'],
        ['dense', Array.from({ length: 6 }, (_, i) => ({ ...fixture.nodes[0], id: 'concept:' + i })), false, ''],
    ]) {
        const host = makeGraphHost();
        await g.renderResearchGraph(host, { loadSnapshot: async () => ({ snapshot: { nodes, edges: [] } }) });
        assertEq(rows, name + ' guidance', host._connections().total === 0, empty);
        const message = host.querySelector('[data-prks-role="graph-summary"]');
        assertEq(rows, name + ' summary', message.textContent, summary);
        assertEq(rows, name + ' summary visibility', message.hidden, !summary);
        g.destroyResearchGraph(host);
    }

    const filterHost = makeGraphHost();
    const concept = fixture.nodes[0];
    const parent = { ...concept, id: 'concept:C-2', record_id: 'C-2', label: 'Parent concept' };
    const snapshot = {
        nodes: [concept, parent],
        edges: [{ id: 'parent-link', type: 'concept_parent', source: concept.id, target: parent.id }],
    };
    await g.renderResearchGraph(filterHost, { loadSnapshot: async () => ({ snapshot }) });
    const conceptsFilter = filterHost.querySelector('[data-graph-filter="concepts"]');
    const filterSummary = filterHost.querySelector('[data-prks-role="graph-summary"]');
    assertEq(rows, 'connected sparse counts', filterSummary.textContent, 'Visible records: 2. Relationships: 1.');
    assertEq(rows, 'connected sparse summary is visible', filterSummary.hidden, false);
    conceptsFilter.checked = false;
    conceptsFilter._on.change();
    assertEq(rows, 'filtering all nodes updates summary', filterSummary.textContent, 'No records match the current graph filters.');
    assertEq(rows, 'a filter turned off counts as a change', filterHost._connections().changes, 1);
    assertEq(rows, 'filtered-empty summary is visible', filterSummary.hidden, false);
    assertEq(rows, 'filtered-empty hides first-concept guidance', filterHost._connections().total, 2);
    conceptsFilter.checked = true;
    conceptsFilter._on.change();
    assertEq(rows, 'restoring concepts restores counts', filterSummary.textContent, 'Visible records: 2. Relationships: 1.');
    assertEq(rows, 'a restored filter is no change', filterHost._connections().changes, 0);
    assertEq(rows, 'restored sparse summary is visible', filterSummary.hidden, false);
    g.destroyResearchGraph(filterHost);

    const findHost = makeGraphHost();
    await g.renderResearchGraph(findHost, {});
    const find = findHost._find();
    find.attrs = {};
    find.setAttribute = function (name, value) { find.attrs[name] = value; };
    find.removeAttribute = function (name) { delete find.attrs[name]; };
    let findFocused = 0;
    find.focus = function () { findFocused += 1; };
    find.value = 'culture';
    find._on.input();
    assertEq(rows, 'find lists hits while typing', findHost._findResults.hidden, false);
    assertEq(rows, 'find reports the open list', find.attrs['aria-expanded'], 'true');
    const activeId = find.attrs['aria-activedescendant'];
    assert(rows, 'find names the active option', !!activeId &&
        String(findHost._findResults.innerHTML).indexOf('id="' + activeId + '"') >= 0, activeId);
    find._on.keydown({ key: 'Enter', preventDefault: function () {} });
    assertEq(rows, 'find selects the hit on Enter', g.getSelectedGraphNodeId(), 'concept:C-1');
    assertEq(rows, 'find hides the list after a pick', findHost._findResults.hidden, true);
    assertEq(rows, 'find reports the closed list', find.attrs['aria-expanded'], 'false');
    assertEq(rows, 'a closed list has no active option', find.attrs['aria-activedescendant'], undefined);
    find._on.keydown({ key: 'ArrowUp', preventDefault: function () {} });
    assertEq(rows, 'ArrowUp reopens the list', findHost._findResults.hidden, false);
    assertEq(rows, 'a reopened list names its active option', find.attrs['aria-activedescendant'], activeId);
    find._on.keydown({ key: 'Escape', preventDefault: function () {} });
    find.value = 'culture';
    find._on.input();
    find._on.keydown({ key: 'Enter', preventDefault: function () {} });
    find._on.keydown({ key: 'ArrowDown', preventDefault: function () {} });
    assertEq(rows, 'ArrowDown reopens the list', findHost._findResults.hidden, false);
    find._on.input();
    assertEq(rows, 'typing reopens the list', findHost._findResults.hidden, false);
    const resultHit = {
        getAttribute: function (name) { return name === 'data-graph-node' ? 'concept:C-1' : null; },
        closest: function (sel) {
            return sel === '[data-prks-role="graph-find-results"]' ? findHost._findResults : null;
        },
    };
    const focusedBefore = findFocused;
    findHost.querySelector('.research-graph')._on.click({
        target: { closest: function (sel) { return sel === '[data-graph-node]' ? resultHit : null; } },
        preventDefault: function () {},
    });
    assertEq(rows, 'a clicked result closes the list', findHost._findResults.hidden, true);
    assertEq(rows, 'a clicked result returns focus to Find', findFocused, focusedBefore + 1);

    fetchCalls.length = 0;
    const conceptHost = makeGraphHost();
    await g.renderResearchGraph(conceptHost, { focus: 'concept:C-1' });
    assert(
        rows,
        'concept focus initial request excludes people',
        fetchCalls[0] && fetchCalls[0].people === false
    );
    assertEq(rows, 'concept focus selects concept node', g.getSelectedGraphNodeId(), 'concept:C-1');

    const cyBefore = fakeElements[fakeElements.length - 1];
    fetchImpl = async function () {
        const err = new Error('too large');
        err.code = 'graph_too_large';
        throw err;
    };
    conceptHost._peopleBox.checked = true;
    const tooLargeOk = await g.reloadGraph(true);
    assertEq(rows, 'people reload graph_too_large returns false', tooLargeOk, false);
    assert(
        rows,
        'people reload requested people',
        fetchCalls[fetchCalls.length - 1] && fetchCalls[fetchCalls.length - 1].people === true
    );
    assertEq(rows, 'people checkbox restored after graph_too_large', conceptHost._peopleBox.checked, false);
    assertEq(rows, 'prior graph kept after graph_too_large', cyBefore.destroyed, false);
    assertEq(rows, 'selection kept after failed people reload', g.getSelectedGraphNodeId(), 'concept:C-1');
    assert(
        rows,
        'graph_too_large status shown',
        String(conceptHost._status.textContent).indexOf('too large to render as a single snapshot') >= 0
    );
    assertEq(rows, 'graph_too_large status visible', conceptHost._status.hidden, false);

    fetchImpl = async function () {
        throw new Error('network');
    };
    conceptHost._peopleBox.checked = true;
    const loadFailOk = await g.reloadGraph(true);
    assertEq(rows, 'people reload ordinary failure returns false', loadFailOk, false);
    assertEq(rows, 'people checkbox restored after load failure', conceptHost._peopleBox.checked, false);
    assertEq(rows, 'prior graph kept after load failure', cyBefore.destroyed, false);
    assert(
        rows,
        'ordinary load failure status shown',
        String(conceptHost._status.textContent).indexOf('Could not load Research Graph.') >= 0
    );

    const leaveHost = makeGraphHost();
    fetchImpl = async function () {
        return fixture;
    };
    await g.renderResearchGraph(leaveHost, {});
    let resolveLeave;
    fetchImpl = function () {
        return new Promise(function (resolve) {
            resolveLeave = resolve;
        });
    };
    const leavePending = g.reloadGraph(true);
    g.destroyResearchGraph(leaveHost);
    leaveHost.innerHTML = 'WORKS PAGE';
    resolveLeave(fixture);
    const leaveResult = await leavePending;
    assertEq(rows, 'stale reload after leave returns false', leaveResult, false);
    assertEq(rows, 'stale reload does not replace left page', leaveHost.innerHTML, 'WORKS PAGE');

    async function untilHeld(list, count) {
        for (let i = 0; i < 20 && list.length < count; i++) await Promise.resolve();
    }

    for (const refreshFails of [false, true]) {
        const earlyHost = makeGraphHost();
        const earlyHeld = [];
        fetchImpl = function () {
            return new Promise(function (resolve, reject) {
                earlyHeld.push({ resolve: resolve, reject: reject });
            });
        };
        const label = refreshFails ? 'failed refresh' : 'refresh';
        const earlyStart = g.renderResearchGraph(earlyHost, { focus: 'concept:C-1' });
        const earlyRefresh = g.reloadGraph();
        assertEq(rows, label + ' waits for the first snapshot', earlyHeld.length, 1);
        earlyHeld[0].resolve(fixture);
        await earlyStart;
        await untilHeld(earlyHeld, 2);
        assertEq(rows, label + ' reads after the first snapshot', earlyHeld.length, 2);
        if (refreshFails) earlyHeld[1].reject(new Error('network'));
        else earlyHeld[1].resolve(fixture);
        assertEq(rows, label + ' result', await earlyRefresh, !refreshFails);
        const earlyCy = fakeElements[fakeElements.length - 1];
        assertEq(rows, label + ' leaves a mounted graph', earlyCy.destroyed, false);
        assertEq(rows, label + ' keeps the route focus', g.getSelectedGraphNodeId(), 'concept:C-1');
        g.destroyResearchGraph(earlyHost);
    }

    const edgeId = 'argument_position:argument:A-1>position:P-1';
    for (const edgeKept of [true, false]) {
        const edgeHost = makeGraphHost();
        fetchImpl = async function () {
            return fixture;
        };
        await g.renderResearchGraph(edgeHost, {});
        g.selectGraphEdge(edgeId);
        fetchImpl = async function () {
            if (edgeKept) return fixture;
            return Object.assign({}, fixture, {
                edges: fixture.edges.filter(function (e) { return e.id !== edgeId; }),
            });
        };
        assertEq(rows, 'edge refresh ' + edgeKept + ' paints', await g.reloadGraph(), true);
        const edgeCy = fakeElements[fakeElements.length - 1];
        assertEq(rows, 'edge refresh ' + edgeKept + ' keeps the edge only when present', g.getSelectedGraphEdgeId(), edgeKept ? edgeId : '');
        assertEq(rows, 'edge refresh ' + edgeKept + ' selects it on the new canvas', edgeCy._selected || '', edgeKept ? edgeId : '');
        g.destroyResearchGraph(edgeHost);
    }

    for (const next of ['work:W-1', '']) {
        const choiceHost = makeGraphHost();
        fetchImpl = async function () {
            return fixture;
        };
        await g.renderResearchGraph(choiceHost, { focus: 'concept:C-1' });
        let releaseChoice;
        fetchImpl = function () {
            return new Promise(function (resolve) {
                releaseChoice = resolve;
            });
        };
        const choiceRefresh = g.reloadGraph();
        if (next) g.selectGraphNode(next);
        else g.clearGraphSelection();
        releaseChoice(fixture);
        assertEq(rows, 'refresh after choosing "' + next + '" paints', await choiceRefresh, true);
        assertEq(rows, 'refresh keeps the choice "' + next + '" made during the read', g.getSelectedGraphNodeId(), next);
        g.destroyResearchGraph(choiceHost);
    }

    for (const toggle of [true, false]) {
        const refusalHost = makeGraphHost();
        fetchImpl = async function () {
            return fixture;
        };
        await g.renderResearchGraph(refusalHost, {});
        if (!toggle) await g.reloadGraph(true);
        const held = [];
        fetchImpl = function (opts) {
            return new Promise(function (resolve) {
                held.push({ opts: opts || {}, resolve: resolve });
            });
        };
        const userPending = g.reloadGraph(toggle);
        const refreshPending = g.reloadGraph();
        assertEq(rows, 'refresh during people ' + toggle + ' keeps the requested filter', held[1].opts.people, toggle);
        held[0].resolve(fixture);
        held[1].resolve(fixture);
        assertEq(rows, 'people ' + toggle + ' reload gives way to the refresh', await userPending, false);
        assertEq(rows, 'refresh during people ' + toggle + ' paints', await refreshPending, true);
        assertEq(rows, 'checkbox keeps people ' + toggle + ' after the refresh', refusalHost._peopleBox.checked, toggle);
        g.destroyResearchGraph(refusalHost);
    }

    const raceHost = makeGraphHost();
    fetchImpl = async function () {
        return fixture;
    };
    await g.renderResearchGraph(raceHost, {});
    const deferred = [];
    fetchImpl = function (opts) {
        return new Promise(function (resolve, reject) {
            deferred.push({ opts: opts || {}, resolve: resolve, reject: reject });
        });
    };
    const onPending = g.reloadGraph(true);
    const offPending = g.reloadGraph(false);
    assertEq(rows, 'rapid toggle started two fetches', deferred.length, 2);
    deferred[1].resolve(fixture);
    const offResult = await offPending;
    assertEq(rows, 'latest people-off reload applies', offResult, true);
    assertEq(rows, 'people checkbox follows latest toggle', raceHost._peopleBox.checked, false);
    raceHost._inspector.innerHTML = '';
    raceHost._status.textContent = '';
    const tooLarge = new Error('too large');
    tooLarge.code = 'graph_too_large';
    deferred[0].reject(tooLarge);
    const onResult = await onPending;
    assertEq(rows, 'older people-on reload is ignored', onResult, false);
    assertEq(rows, 'stale people-on does not restore people', raceHost._peopleBox.checked, false);
    assert(
        rows,
        'stale people-on failure does not paint error',
        String(raceHost._inspector.innerHTML).indexOf('too large') < 0 &&
            String(raceHost._status.textContent).indexOf('too large') < 0
    );

    fetchImpl = async function () {
        return fixture;
    };
    const liveBeforeOwners = sandbox.__prksResearchGraphLiveCount || 0;
    assertEq(rows, 'focused pane still holds one graph', liveBeforeOwners, 1);
    const cyMark = fakeElements.length;
    const mainCtx = makeCtx('main');
    const sideCtx = makeCtx('side');
    const mainHost = makeGraphHost();
    const sideHost = makeGraphHost();
    await g.renderResearchGraph(mainHost, { ctx: mainCtx });
    await g.renderResearchGraph(sideHost, { ctx: sideCtx });
    const mainCy = fakeElements[cyMark];
    const sideCy = fakeElements[cyMark + 1];
    const mainCanvas = mainHost.querySelector('[data-prks-role="graph-canvas"]');
    const sideCanvas = sideHost.querySelector('[data-prks-role="graph-canvas"]');
    assertEq(rows, 'two owners retain two live graphs', sandbox.__prksResearchGraphLiveCount, liveBeforeOwners + 2);
    assertEq(rows, 'main cytoscape stays mounted', mainCy.destroyed, false);
    assertEq(rows, 'secondary cytoscape stays mounted', sideCy.destroyed, false);
    const mainObs = resizeObservers.filter(function (obs) {
        return obs.target === mainCanvas && !obs.disconnected;
    });
    const sideObs = resizeObservers.filter(function (obs) {
        return obs.target === sideCanvas && !obs.disconnected;
    });
    assertEq(rows, 'main canvas has one observer', mainObs.length, 1);
    assertEq(rows, 'secondary canvas has one observer', sideObs.length, 1);

    const framesBefore = pendingFrames.size;
    const mainRuntime = mainCtx.getResource('researchGraph');
    const mainDbg = mainRuntime.debug();
    assertEq(rows, 'main debug reports resize observer', mainDbg.resizeObserverLive, true);
    assert(rows, 'main debug reports chrome listener count', typeof mainDbg.chromeListenerCount === 'number');
    mainRuntime.selectNode('concept:C-1');
    assertEq(rows, 'a selected node moves to the middle', mainCy._moved, 'animated');
    sandbox.prksAnimationsReduced = function () { return true; };
    mainRuntime.selectNode('work:W-1');
    assertEq(rows, 'with reduced motion the map is there at once', mainCy._moved, 'at once');
    delete sandbox.prksAnimationsReduced;
    assertEq(rows, 'owner keeps one resize frame', pendingFrames.size, framesBefore + 1);

    g.destroyResearchGraph(mainHost);
    assertEq(rows, 'destroying main leaves secondary', sandbox.__prksResearchGraphLiveCount, liveBeforeOwners + 1);
    assertEq(rows, 'main cytoscape destroyed', mainCy.destroyed, true);
    assertEq(rows, 'secondary cytoscape kept', sideCy.destroyed, false);
    assertEq(rows, 'main observer disconnected', mainObs[0].disconnected, true);
    assertEq(rows, 'secondary observer kept', sideObs[0].disconnected, false);
    assertEq(rows, 'destroy cancels both frames of the owner, for the size and for the names', pendingFrames.size, framesBefore - 1);
    assert(rows, 'secondary resource remains', sideCtx.getResource('researchGraph') != null);

    g.destroyResearchGraph(sideHost);
    assertEq(rows, 'both owners released', sandbox.__prksResearchGraphLiveCount, liveBeforeOwners);
    assertEq(rows, 'secondary cytoscape destroyed', sideCy.destroyed, true);
    assertEq(rows, 'secondary observer disconnected', sideObs[0].disconnected, true);
    assertEq(rows, 'secondary resource cleared', sideCtx.getResource('researchGraph'), undefined);

    const staleCtx = makeCtx('stale');
    const staleHost = makeGraphHost();
    let resolveStale;
    fetchImpl = function () {
        return new Promise(function (resolve) {
            resolveStale = resolve;
        });
    };
    const countAtStaleStart = sandbox.__prksResearchGraphLiveCount || 0;
    const stalePending = g.renderResearchGraph(staleHost, { ctx: staleCtx });
    assertEq(rows, 'in-flight start has not created cytoscape', sandbox.__prksResearchGraphLiveCount, countAtStaleStart);
    staleCtx.clearResource('researchGraph');
    staleHost.innerHTML = 'LEFT';
    resolveStale(fixture);
    await stalePending;
    assertEq(rows, 'stale start does not replace left page', staleHost.innerHTML, 'LEFT');
    assertEq(rows, 'stale start does not mount', sandbox.__prksResearchGraphLiveCount, countAtStaleStart);
    assertEq(rows, 'stale owner stays empty', staleCtx.getResource('researchGraph'), undefined);

    const sharedInspector = {
        innerHTML: '',
        _attrs: {},
        getAttribute: function (name) {
            return sharedInspector._attrs[name] || null;
        },
        setAttribute: function (name, value) {
            sharedInspector._attrs[name] = String(value);
        },
        removeAttribute: function (name) {
            delete sharedInspector._attrs[name];
        },
        addEventListener: function () {},
    };
    const savedFocused = sandbox.prksGetFocusedTabContext;
    const savedDocument = sandbox.document;
    const savedVisibility = sandbox.prksRefreshFocusedRightPanelVisibility;
    let visibilityCalls = 0;
    let focusedOwner = null;
    sandbox.document = {
        getElementById: function (id) {
            if (id !== 'panel-content') return null;
            return {
                querySelector: function (sel) {
                    return sel === '#prks-graph-inspector' ? sharedInspector : null;
                },
            };
        },
    };
    sandbox.prksGetFocusedTabContext = function () {
        return focusedOwner;
    };
    sandbox.prksRefreshFocusedRightPanelVisibility = function () {
        visibilityCalls += 1;
    };
    try {
        fetchImpl = async function () {
            return fixture;
        };
        const focusMain = makeCtx('focus-main');
        const focusSide = makeCtx('focus-side');
        focusedOwner = focusMain;
        const focusMainHost = makeGraphHost();
        const focusSideHost = makeGraphHost();
        await g.renderResearchGraph(focusMainHost, { ctx: focusMain, focus: 'person:P-123' });
        const mainPaint = sharedInspector.innerHTML;
        assert(
            rows,
            'focused main paints its inspector',
            mainPaint.indexOf('Max Horkheimer') >= 0
        );
        assertEq(rows, 'focused main reports its selection', g.getSelectedGraphNodeId(), 'person:P-123');
        visibilityCalls = 0;
        await g.renderResearchGraph(focusSideHost, { ctx: focusSide, focus: 'concept:C-1' });
        assertEq(rows, 'unfocused secondary leaves the inspector', sharedInspector.innerHTML, mainPaint);
        assert(
            rows,
            'unfocused secondary does not paint its node',
            sharedInspector.innerHTML.indexOf('Culture Industry') < 0
        );
        assertEq(rows, 'unfocused secondary skips panel visibility', visibilityCalls, 0);
        assertEq(
            rows,
            'secondary keeps its own selection',
            focusSide.getResource('researchGraph').getSelectedId(),
            'concept:C-1'
        );
        assertEq(rows, 'main selection stays pane-local', g.getSelectedGraphNodeId(), 'person:P-123');
        focusedOwner = focusSide;
        g.renderGraphInspector();
        assert(
            rows,
            'focusing secondary paints its inspector',
            sharedInspector.innerHTML.indexOf('Culture Industry') >= 0
        );
        assert(rows, 'focusing secondary replaces the main inspector', sharedInspector.innerHTML !== mainPaint);
        g.destroyResearchGraph(focusMainHost);
        g.destroyResearchGraph(focusSideHost);
    } finally {
        sandbox.prksGetFocusedTabContext = savedFocused;
        sandbox.prksRefreshFocusedRightPanelVisibility = savedVisibility;
        if (savedDocument === undefined) delete sandbox.document;
        else sandbox.document = savedDocument;
    }

    fetchImpl = async function () {
        return fixture;
    };
    const lifeCtx = makeCtx('life');
    const lifeHost = makeGraphHost();
    const liveAtReplace = sandbox.__prksResearchGraphLiveCount || 0;
    const cyAtReplace = fakeElements.length;
    await g.renderResearchGraph(lifeHost, { ctx: lifeCtx });
    const graphA = fakeElements[cyAtReplace];
    const runtimeA = lifeCtx.getResource('researchGraph');
    await g.renderResearchGraph(lifeHost, { ctx: lifeCtx });
    const graphB = fakeElements[cyAtReplace + 1];
    assertEq(rows, 'replacement disposes the previous cytoscape once', graphA.destroyed, true);
    assertEq(rows, 'replacement keeps one live graph', sandbox.__prksResearchGraphLiveCount, liveAtReplace + 1);
    assert(rows, 'replacement installs the new runtime', lifeCtx.getResource('researchGraph') !== runtimeA);
    assertEq(rows, 'replacement cytoscape stays mounted', graphB.destroyed, false);

    const destroyCtx = makeCtx('destroy-once');
    const destroyHost = makeGraphHost();
    const liveBeforeDestroy = sandbox.__prksResearchGraphLiveCount || 0;
    await g.renderResearchGraph(destroyHost, { ctx: destroyCtx });
    const destroyCy = fakeElements[fakeElements.length - 1];
    destroyCtx.releaseOwner();
    destroyCtx.releaseOwner();
    assertEq(rows, 'owner release disposes the graph once', sandbox.__prksResearchGraphLiveCount, liveBeforeDestroy);
    assertEq(rows, 'released cytoscape is destroyed', destroyCy.destroyed, true);
    assertEq(rows, 'released owner has no graph', destroyCtx.getResource('researchGraph'), undefined);

    const paneMain = makeCtx('pane-main');
    const paneSide = makeCtx('pane-side');
    const paneMainHost = makeGraphHost();
    const paneSideHost = makeGraphHost();
    await g.renderResearchGraph(paneMainHost, { ctx: paneMain });
    await g.renderResearchGraph(paneSideHost, { ctx: paneSide });
    const paneMainCy = fakeElements[fakeElements.length - 2];
    const paneSideCy = fakeElements[fakeElements.length - 1];
    paneMain.releaseOwner();
    assertEq(rows, 'one pane release keeps the other cytoscape', paneSideCy.destroyed, false);
    assertEq(rows, 'released pane cytoscape is gone', paneMainCy.destroyed, true);
    assert(rows, 'other pane still owns its graph', paneSide.getResource('researchGraph') != null);
    paneSide.releaseOwner();

    const warmCtx = makeCtx('warm-graph');
    const warmHost = makeGraphHost();
    const cyBeforeWarm = fakeElements.length;
    await g.renderResearchGraph(warmHost, { ctx: warmCtx });
    const warmCy = fakeElements[cyBeforeWarm];
    const warmLive = sandbox.__prksResearchGraphLiveCount || 0;
    warmCtx.warmSuspend();
    warmCtx.warmSuspend();
    assertEq(rows, 'warm park releases the non-suspendable graph once', warmCy.destroyed, true);
    assertEq(rows, 'warm park drops one live graph', sandbox.__prksResearchGraphLiveCount, warmLive - 1);
    assertEq(rows, 'warm park clears the graph resource', warmCtx.getResource('researchGraph'), undefined);
    warmCtx.resumeOwner();
    assertEq(rows, 'warm resume does not create another cytoscape', fakeElements.length, cyBeforeWarm + 1);
    assertEq(rows, 'warm resume leaves the graph unregistered', warmCtx.getResource('researchGraph'), undefined);

    const parkedCtx = makeCtx('parked-register');
    parkedCtx.warmSuspend();
    const cyBeforeParkedRegister = fakeElements.length;
    const parkedHost = makeGraphHost();
    await g.renderResearchGraph(parkedHost, { ctx: parkedCtx, routeGen: parkedCtx.generation });
    assertEq(rows, 'parked owner rejects a graph completion', parkedCtx.getResource('researchGraph'), undefined);
    assertEq(rows, 'parked graph completion does not mount cytoscape', fakeElements.length, cyBeforeParkedRegister);
    assert(rows, 'warm park does not stale the graph ticket', parkedCtx.resourceRegistry.accepts(parkedCtx.resourceTicket()));
    parkedCtx.resumeOwner();
    await g.renderResearchGraph(parkedHost, { ctx: parkedCtx, routeGen: parkedCtx.generation });
    assertEq(rows, 'resume then mount creates one cytoscape', fakeElements.length, cyBeforeParkedRegister + 1);
    parkedCtx.releaseOwner();

    const coldCtx = makeCtx('cold-graph');
    const coldHost = makeGraphHost();
    await g.renderResearchGraph(coldHost, { ctx: coldCtx });
    const coldCy = fakeElements[fakeElements.length - 1];
    coldCtx.resourceRegistry.releaseAll();
    coldCtx.resumeOwner();
    assertEq(rows, 'cold park destroys the cytoscape', coldCy.destroyed, true);
    assertEq(rows, 'cold park leaves no graph to resume', coldCtx.getResource('researchGraph'), undefined);

    const routeCtx = makeCtx('route-swap');
    const routeHostA = makeGraphHost();
    let resolveRouteA;
    fetchImpl = function () {
        return new Promise(function (resolve) {
            resolveRouteA = resolve;
        });
    };
    const cyBeforeRoute = fakeElements.length;
    const pendingRouteA = g.renderResearchGraph(routeHostA, { ctx: routeCtx, routeGen: routeCtx.generation });
    routeCtx.beginRoute();
    fetchImpl = async function () {
        return fixture;
    };
    const routeHostB = makeGraphHost();
    await g.renderResearchGraph(routeHostB, { ctx: routeCtx, routeGen: routeCtx.generation });
    const routeCyB = fakeElements[fakeElements.length - 1];
    resolveRouteA(fixture);
    await pendingRouteA;
    assertEq(rows, 'stale route completion does not mount a second cytoscape', fakeElements.length, cyBeforeRoute + 1);
    assertEq(rows, 'replacement route keeps its cytoscape', routeCyB.destroyed, false);
    assert(rows, 'stale completion does not own the replacement', routeCtx.getResource('researchGraph') !== undefined);
    assertEq(rows, 'stale host was not rewritten', routeHostA.innerHTML, '');

    const repeatCtx = makeCtx('repeat');
    const repeatHost = makeGraphHost();
    const framesAtRepeat = pendingFrames.size;
    for (let pass = 0; pass < 3; pass++) {
        await g.renderResearchGraph(repeatHost, { ctx: repeatCtx });
        repeatCtx.getResource('researchGraph').selectNode('concept:C-1');
        g.destroyResearchGraph(repeatHost);
        assertEq(rows, 'pass ' + pass + ' releases listeners', repeatHost._bound(), 0);
        assertEq(rows, 'pass ' + pass + ' releases the resize frame', pendingFrames.size, framesAtRepeat);
    }
    const repeatCanvas = repeatHost.querySelector('[data-prks-role="graph-canvas"]');
    const repeatLiveObs = resizeObservers.filter(function (obs) {
        return obs.target === repeatCanvas && !obs.disconnected;
    });
    assertEq(rows, 'repeated mount leaves no live observer', repeatLiveObs.length, 0);
    assertEq(rows, 'repeated mount leaves no graph resource', repeatCtx.getResource('researchGraph'), undefined);

    const roleMain = makeCtx('role-main');
    const roleSide = makeCtx('role-side');
    const roleMainHost = makeGraphHost();
    const roleSideHost = makeGraphHost();
    await g.renderResearchGraph(roleMainHost, { ctx: roleMain });
    await g.renderResearchGraph(roleSideHost, { ctx: roleSide });
    const roleMainRuntime = roleMain.getResource('researchGraph');
    const roleSideRuntime = roleSide.getResource('researchGraph');
    const roleMainCy = fakeElements[fakeElements.length - 2];
    const promoted = roleSide;
    const demoted = roleMain;
    assert(rows, 'role swap keeps the promoted runtime', promoted.getResource('researchGraph') === roleSideRuntime);
    assert(rows, 'role swap keeps the demoted runtime', demoted.getResource('researchGraph') === roleMainRuntime);
    assertEq(rows, 'role swap does not destroy the demoted cytoscape', roleMainCy.destroyed, false);
    roleMain.releaseOwner();
    roleSide.releaseOwner();

    const oldOwner = makeCtx('same-tab');
    const oldHost = makeGraphHost();
    let resolveOld;
    fetchImpl = function () {
        return new Promise(function (resolve) {
            resolveOld = resolve;
        });
    };
    const pendingOld = g.renderResearchGraph(oldHost, { ctx: oldOwner, routeGen: oldOwner.generation });
    const oldTicket = oldOwner.resourceTicket(oldOwner.generation);
    oldOwner.releaseOwner();
    const newOwner = makeCtx('same-tab');
    fetchImpl = async function () {
        return fixture;
    };
    const newHost = makeGraphHost();
    await g.renderResearchGraph(newHost, { ctx: newOwner, routeGen: newOwner.generation });
    const newCy = fakeElements[fakeElements.length - 1];
    const planted = { id: 'stale-plant' };
    let plantedDisposes = 0;
    const plantedResult = newOwner.resourceRegistry.register(oldTicket, {
        kind: 'researchGraph',
        value: planted,
        dispose: function () { plantedDisposes += 1; },
    });
    resolveOld(fixture);
    await pendingOld;
    assertEq(rows, 'old owner ticket cannot register on the replacement', plantedResult, 'rejected');
    assertEq(rows, 'rejected plant is not disposed', plantedDisposes, 0);
    assertEq(rows, 'replacement cytoscape survives the old completion', newCy.destroyed, false);
    assert(rows, 'replacement still owns its own graph', newOwner.getResource('researchGraph') !== planted);
    newOwner.releaseOwner();

    /* Without People, a Person a Project also links stays in the snapshot, hidden while Projects are off. */
    const linkedOnly = Object.assign({}, fixture, { nodes: fixture.nodes.map((n) =>
        (n.id === 'person:P-123' ? Object.assign({}, n, { via_projects: true }) : n)) });
    sandbox.fetchResearchGraph = async function (opts) {
        return opts && opts.people ? fixture : linkedOnly;
    };
    const hiddenHost = makeGraphHost();
    await g.renderResearchGraph(hiddenHost, { focus: 'person:P-123' });
    assertEq(rows, 'a Person the graph holds is selected with People on', g.getSelectedGraphNodeId(), 'person:P-123');
    assertEq(rows, 'People off reloads', await g.reloadGraph(false), true);
    assertEq(rows, 'People turned off on a person focus counts as a change', hiddenHost._connections().changes, 1);
    assertEq(rows, 'a reload that hides the selection clears it', g.getSelectedGraphNodeId(), '');
    assertEq(rows, 'a hidden selection closes the inspector', g.prksResearchGraphHasInspectorSelection(), false);

    const projectSnapshot = Object.assign({}, fixture, {
        nodes: fixture.nodes.concat([
            { id: 'project:R-1', record_id: 'R-1', type: 'project', label: 'Survey project', route: '#/projects/R-1' },
        ]),
        meta: Object.assign({}, fixture.meta, { projects_included: true }),
    });
    const projectHost = makeGraphHost();
    await g.renderResearchGraph(projectHost, {
        focus: 'project:R-1',
        loadSnapshot: async () => ({ snapshot: projectSnapshot }),
    });
    assertEq(rows, 'Projects a project focus turns on is no changed filter', projectHost._connections().changes, 0);
    const projectConcepts = projectHost.querySelector('[data-graph-filter="concepts"]');
    projectConcepts.checked = false;
    projectConcepts._on.change();
    assertEq(rows, 'a filter turned off on a project focus counts once', projectHost._connections().changes, 1);
    g.destroyResearchGraph(projectHost);

    const passed = rows.filter((r) => r.ok).length;
    const failed = rows.filter((r) => !r.ok).length;
    rows.forEach((r) => {
        console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? ' — ' + r.detail : ''));
    });
    console.log(passed + ' passed, ' + failed + ' failed');
    if (failed) process.exit(1);
})().catch(function (err) {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
