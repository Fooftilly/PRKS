#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '../..');
globalThis.prksOwnerResource = require(path.join(rootDir, 'frontend/js/owner-resource.js'));
require(path.join(rootDir, 'frontend/js/i18n.js'));
const tc = require(path.join(rootDir, 'frontend/js/tab-context.js'));
const tilingApi = require(path.join(rootDir, 'frontend/js/workspace-tiling.js'));
const worksSrc = fs.readFileSync(path.join(rootDir, 'frontend/js/components/works.js'), 'utf8');

const {
    prksEnsureTabContext,
    prksDestroyAllTabContexts,
    prksForEachLiveTabContext,
    prksForEachMountedTabContext,
} = tc;

let passed = 0;
let failed = 0;
let bannedQuery = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function makeWorkspace(id, opts) {
    opts = opts || {};
    const styleVars = {};
    const handleListeners = Object.create(null);
    const handleClasses = new Set();
    const wsClasses = new Set(opts.classes || []);
    let captured = null;
    let tiledAncestor = !!opts.inTiled;
    const handle = {
        offsetHeight: 11,
        offsetWidth: 16,
        setAttribute: function () {},
        addEventListener: function (type, fn) { (handleListeners[type] || (handleListeners[type] = [])).push(fn); },
        removeEventListener: function (type, fn) {
            handleListeners[type] = (handleListeners[type] || []).filter(function (x) { return x !== fn; });
        },
        dispatch: function (type, ev) { (handleListeners[type] || []).slice().forEach(function (fn) { fn(ev || {}); }); },
        setPointerCapture: function (id) { captured = id; },
        hasPointerCapture: function (id) { return captured === id; },
        releasePointerCapture: function (id) { if (captured === id) captured = null; },
        classList: {
            add: function (c) { handleClasses.add(c); },
            remove: function (c) { handleClasses.delete(c); },
            contains: function (c) { return handleClasses.has(c); },
        },
        querySelector: function () {
            return null;
        },
    };
    const ws = {
        workId: id,
        clientWidth: opts.clientWidth != null ? opts.clientWidth : 800,
        classList: {
            contains: function (c) {
                return wsClasses.has(c);
            },
            add: function (c) { wsClasses.add(c); },
            remove: function (c) { wsClasses.delete(c); },
            toggle: function (c, force) {
                const on = force === undefined ? !wsClasses.has(c) : !!force;
                if (on) wsClasses.add(c);
                else wsClasses.delete(c);
                return on;
            },
        },
        getAttribute: function (k) {
            return k === 'data-work-id' ? id : null;
        },
        querySelector: function (sel) {
            if (sel === '.work-split-handle') return handle;
            if (sel === '.work-notes-pane') return { getBoundingClientRect: function () { return { width: 280, height: 320, top: 0, bottom: 320 }; } };
            return null;
        },
        style: {
            setProperty: function (k, v) {
                styleVars[k] = v;
            },
            getPropertyValue: function (k) {
                return styleVars[k] || '';
            },
        },
        getBoundingClientRect: function () {
            return { width: ws.clientWidth, height: 600, top: 0, bottom: 600 };
        },
        closest: function (sel) {
            if (sel === '.prks-workspace-canvas--tiled') return tiledAncestor ? { className: 'prks-workspace-canvas--tiled' } : null;
            if (sel === '.work-workspace' || !sel) return ws;
            return null;
        },
        _vars: styleVars,
        _handle: handle,
        _classes: wsClasses,
        _setTiled: function (v) { tiledAncestor = !!v; },
    };
    return ws;
}

function makeRoot(ws) {
    return {
        querySelector: function (sel) {
            if (String(sel).indexOf('.work-workspace') !== -1) return ws;
            return null;
        },
        querySelectorAll: function () {
            return [];
        },
    };
}

prksDestroyAllTabContexts();
const ctxA = prksEnsureTabContext('notes-a');
const ctxB = prksEnsureTabContext('notes-b');
const wsA = makeWorkspace('WA');
const wsB = makeWorkspace('WB');
ctxA.root = makeRoot(wsA);
ctxB.root = makeRoot(wsB);
ctxA.mounted = true;
ctxB.mounted = true;
ctxA.query = function (sel) {
    return ctxA.root.querySelector(sel);
};
ctxB.query = function (sel) {
    return ctxB.root.querySelector(sel);
};

let refreshA = 0;
let refreshB = 0;
ctxA.registerResource(ctxA.resourceTicket(), {
    kind: 'workNotes',
    value: { editor: {
        codemirror: {
            refresh: function () {
                refreshA += 1;
            },
        },
    } },
    suspendable: true,
    dispose: function () {},
});
ctxB.registerResource(ctxB.resourceTicket(), {
    kind: 'workNotes',
    value: { editor: {
        codemirror: {
            refresh: function () {
                refreshB += 1;
            },
        },
    } },
    suspendable: true,
    dispose: function () {},
});

const documentListeners = Object.create(null);
const windowListeners = Object.create(null);
const observers = [];
const sandbox = {
    prksI18n: globalThis.prksI18n,
    window: {},
    document: {
        documentElement: { classList: { contains: function () { return false; }, toggle: function () {} } },
        getElementById: function () {
            return null;
        },
        querySelector: function () {
            bannedQuery += 1;
            throw new Error('document.querySelector must not be used for Work notes layout');
        },
        querySelectorAll: function () {
            return [];
        },
        addEventListener: function (type, fn) { (documentListeners[type] || (documentListeners[type] = [])).push(fn); },
        removeEventListener: function (type, fn) {
            documentListeners[type] = (documentListeners[type] || []).filter(function (x) { return x !== fn; });
        },
        dispatch: function (type, ev) { (documentListeners[type] || []).slice().forEach(function (fn) { fn(ev || {}); }); },
        createElement: function () {
            return { style: {}, setAttribute: function () {}, classList: { add: function () {}, remove: function () {}, contains: function () { return false; } } };
        },
    },
    localStorage: { getItem: function () { return null; }, setItem: function () {} },
    prksReadWorkLayoutPref: function (key) { return sandbox.localStorage.getItem(key); },
    prksWriteWorkLayoutPref: function (key, value) { sandbox.localStorage.setItem(key, value); },
    prksSyncMobileToggleButtons: function () {},
    requestAnimationFrame: function (fn) {
        fn();
    },
    addEventListener: function (type, fn) { (windowListeners[type] || (windowListeners[type] = [])).push(fn); },
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    ResizeObserver: function () {
        this.observe = function () { observers.push(this); };
        this.disconnect = function () { observers.splice(observers.indexOf(this), 1); };
    },
    prksGetFocusedTabContext: function () {
        throw new Error('must not depend on focusedTabId');
    },
    prksForEachLiveTabContext: prksForEachLiveTabContext,
    prksForEachMountedTabContext: prksForEachMountedTabContext,
    /* Shared narrow predicate (CSS max-width inclusive) — production path works.js uses. */
    PRKS_WORKSPACE_NARROW_PX: tilingApi.PRKS_WORKSPACE_NARROW_PX,
    prksWorkspaceWidthIsNarrow: tilingApi.prksWorkspaceWidthIsNarrow,
    prksNoteOwner: ctx => ctx.getEntity('work') || ctx.getEntity('note'),
    prksNoteSave: require(path.join(rootDir, 'frontend/js/note-save.js')),
    prksNameFilterKey: require(path.join(rootDir, 'frontend/js/research-links.js')).prksNameFilterKey,
    prksSameSpelling: require(path.join(rootDir, 'frontend/js/research-links.js')).prksSameSpelling,
    prksKeyIs: require(path.join(rootDir, 'frontend/js/research-links.js')).prksKeyIs,
    prksKeyStarts: require(path.join(rootDir, 'frontend/js/research-links.js')).prksKeyStarts,
    prksKeyHas: require(path.join(rootDir, 'frontend/js/research-links.js')).prksKeyHas,
    prksNameMatches: require(path.join(rootDir, 'frontend/js/research-links.js')).prksNameMatches,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.runInNewContext(
    worksSrc +
        '\nthis.prksReapplyWorkNotesSplitLayout = prksReapplyWorkNotesSplitLayout;' +
        '\nthis.setupWorkNotesSplitResize = setupWorkNotesSplitResize;',
    sandbox
);

function testNotesToolbarNavigation() {
    const keys = {};
    let preview = false;
    let onClassChange;
    sandbox.MutationObserver = class {
        constructor(callback) { onClassChange = callback; }
        observe() {}
    };
    const buttons = Array.from({ length: 14 }, (_, i) => ({
        disabled: i === 1,
        classList: { contains: name => name === 'no-disable' && [10, 11, 12].includes(i) },
        tabIndex: -1,
        closest: () => i === 6 ? {} : null,
        getClientRects: () => [{}],
        focus() { active = this; sandbox.document.activeElement = this; },
    }));
    let active = buttons[0];
    const moreTools = sandbox.prksNotesMoreTools;
    sandbox.prksNotesMoreTools = () => () => {};
    sandbox.prksBindNotesToolbar({
        closest: () => null,
        classList: { contains: name => name === 'disabled-for-preview' && preview },
        querySelector: () => null,
        querySelectorAll: () => buttons,
        setAttribute() {},
        addEventListener(name, fn) { keys[name] = fn; },
    });
    function press(key) {
        keys.keydown({ key, target: active, preventDefault() {}, stopPropagation() {} });
    }
    assertEq('notes toolbar has one entry point', buttons.filter(b => b.tabIndex === 0).length, 1);
    press('ArrowRight');
    assert('arrow skips locked commands', active === buttons[2]);
    press('ArrowDown');
    assert('down is the next tool', active === buttons[3]);
    press('ArrowUp');
    assert('up is the previous tool', active === buttons[2]);
    press('Home');
    assert('Home returns to the first tool', active === buttons[0]);
    press('ArrowLeft');
    assert('left wraps to Help', active === buttons[13]);
    assertEq('only the current tool is tabbable', buttons.filter(b => b.tabIndex === 0).length, 1);
    keys.focusin({ target: buttons[5] });
    assert('a clicked tool becomes the tab stop', buttons[5].tabIndex === 0 && buttons[13].tabIndex === -1);
    keys.focusin({ target: buttons[6] });
    assert('a tool in the closed menu is never the tab stop', buttons[6].tabIndex === -1 && buttons[5].tabIndex === 0);
    preview = true;
    onClassChange();
    assert('preview moves the tab stop to an available tool', buttons[10].tabIndex === 0 && buttons[13].tabIndex === -1);
    assert('preview prevents insertion', buttons[8].inert && buttons[9].inert);
    buttons[10].focus();
    press('ArrowLeft');
    assert('preview skips the insertion tools', active === buttons[12]);
    preview = false;
    onClassChange();
    buttons[3].focus();
    preview = true;
    onClassChange();
    assert('a tool that locks under focus hands focus to the tab stop', !active.inert && active.tabIndex === 0 && active !== buttons[3]);
    preview = false;
    onClassChange();
    press('Home');
    press('ArrowRight');
    assert('closing preview restores insert tools and respects locks', !buttons[9].inert && active === buttons[2]);
    sandbox.prksNotesMoreTools = moreTools;
    delete sandbox.MutationObserver;
}
testNotesToolbarNavigation();

sandbox.prksReapplyWorkNotesSplitLayout(ctxA);
assert('A workspace side width set', !!wsA._vars['--work-notes-width']);
assert('B workspace untouched', !wsB._vars['--work-notes-width'] && !wsB._vars['--work-notes-height']);
assertEq('A editor refreshed', refreshA >= 1, true);
assertEq('B editor not refreshed', refreshB, 0);
assertEq('no document.querySelector', bannedQuery, 0);
assert('A uses stacked-wide side class', wsA._classes.has('work-workspace--side'));

sandbox.prksReapplyWorkNotesSplitLayout(ctxB);
assert('B workspace side width set', !!wsB._vars['--work-notes-width']);
assertEq('still no document.querySelector', bannedQuery, 0);

function runLayoutModeMatrix() {
    const ctxL = prksEnsureTabContext('notes-layout');
    ctxL.mounted = true;
    const wsL = makeWorkspace('W-layout', { clientWidth: 800, inTiled: false });
    ctxL.root = makeRoot(wsL);
    ctxL.query = function (sel) {
        return ctxL.root.querySelector(sel);
    };
    sandbox.prksGetMobileWorkNotesRightEnabled = function () {
        return false;
    };

    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assertEq('default notes width follows the pane', wsL._vars['--work-notes-width'], '304px');
    assertEq('wide sidecar has a readable minimum', sandbox.prksClampWorkNotesSideWidth(wsL, wsL._handle, 160), 280);
    assertEq('saved width wins over the default', sandbox.prksWorkNotesPreferredWidth(wsL, '360'), 360);
    const paneOf = shown => ({ clientWidth: 1600, querySelector: selector => (selector === shown ? {} : null) });
    assertEq('a saved width below the minimum becomes the minimum', sandbox.prksWorkNotesPreferredWidth(paneOf(null), '160'), 280);
    assertEq('large default leaves room for the PDF', sandbox.prksWorkNotesPreferredWidth(paneOf(null), null), 420);
    const video = paneOf('.work-video-pane');
    video.clientWidth = 1200;
    assertEq('notes beside a video start narrower', sandbox.prksWorkNotesPreferredWidth(video, null), 360);
    assertEq('drag limit matches the largest restorable width', sandbox.prksClampWorkNotesSideWidth(wsL, wsL._handle, 700), 600);
    assert('stacked wide uses side sidecar', wsL._classes.has('work-workspace--side'));
    assert('stacked wide does not use drawer', !wsL._classes.has('work-workspace--notes-drawer'));

    /* CSS @container (max-width: 720px) includes 720 — JS consumer must match via
     * shared prksWorkspaceWidthIsNarrow (not an E2E clientWidth override). */
    assertEq('shared helper treats 720 as narrow', sandbox.prksWorkspaceWidthIsNarrow(720), true);
    assertEq('shared helper treats 721 as wide', sandbox.prksWorkspaceWidthIsNarrow(721), false);
    wsL.clientWidth = 720;
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('exact 720px stacked uses drawer', wsL._classes.has('work-workspace--notes-drawer'));
    assert('exact 720px stacked is not side', !wsL._classes.has('work-workspace--side'));

    wsL.clientWidth = 721;
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('721px stacked uses side sidecar', wsL._classes.has('work-workspace--side'));
    assert('721px stacked does not use drawer', !wsL._classes.has('work-workspace--notes-drawer'));

    wsL._setTiled(true);
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('tiled expanded never uses side', !wsL._classes.has('work-workspace--side'));
    assert('tiled expanded uses drawer', wsL._classes.has('work-workspace--notes-drawer'));

    wsL._setTiled(false);
    wsL.clientWidth = 500;
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('narrow stacked uses drawer', wsL._classes.has('work-workspace--notes-drawer'));
    assert('narrow stacked without force is not side', !wsL._classes.has('work-workspace--side'));

    sandbox.prksGetMobileWorkNotesRightEnabled = function () {
        return true;
    };
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('narrow stacked + force uses side sidecar', wsL._classes.has('work-workspace--side'));
    assert('narrow stacked + force does not use drawer', !wsL._classes.has('work-workspace--notes-drawer'));
    const narrow = wsL.clientWidth;
    wsL.clientWidth = 415;
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('force without room for both parts uses the drawer', !wsL._classes.has('work-workspace--side') && wsL._classes.has('work-workspace--notes-drawer'));
    wsL.clientWidth = 416;
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('force with room for both parts uses the sidecar', wsL._classes.has('work-workspace--side'));
    wsL.clientWidth = narrow;

    /* Preference must never turn tiled Notes into a side strip against the splitter. */
    wsL._setTiled(true);
    wsL.clientWidth = 400;
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('tiled + narrow + force still never uses side', !wsL._classes.has('work-workspace--side'));
    assert('tiled + narrow + force still uses drawer', wsL._classes.has('work-workspace--notes-drawer'));

    wsL.clientWidth = 800;
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('tiled + wide + force still never uses side', !wsL._classes.has('work-workspace--side'));
    assert('tiled + wide + force still uses drawer', wsL._classes.has('work-workspace--notes-drawer'));

    wsL._setTiled(false);
    wsL.clientWidth = 400;
    wsL._classes.add('work-workspace--notes-collapsed');
    wsL._classes.delete('work-workspace--side');
    wsL._classes.delete('work-workspace--notes-drawer');
    sandbox.prksGetMobileWorkNotesRightEnabled = function () {
        return false;
    };
    sandbox.prksReapplyWorkNotesSplitLayout(ctxL);
    assert('collapsed never uses drawer', !wsL._classes.has('work-workspace--notes-drawer'));
}

runLayoutModeMatrix();

function tick() {
    return new Promise(function (resolve) {
        setTimeout(resolve, 0);
    });
}

function installDurableSave(pending) {
    sandbox.prksWorkNoteObserved = function () {
        return { value: '', revision: 0 };
    };
    sandbox.prksWorkNoteEditRevision = function (base) { return base.revision; };
    sandbox.prksRefreshPendingWorkNotes = async function () { return []; };
    sandbox.prksWorkNoteOperations = function () { return []; };
    sandbox.prksSaveWorkNoteDurably = function () {
        return new Promise(function (resolve, reject) {
            pending.push(function (result) {
                if (result instanceof Error) reject(result);
                else resolve(result);
            });
        });
    };
}

/* A test editor resource that reads save state from its session, as initEasyMDE's does. */
function withSession(fields, ctx) {
    const session = function () { return ctx.ui.workResearchNoteSession; };
    const view = function () { return sandbox.prksNoteSave.noteSaveView(session()); };
    return Object.defineProperties(fields, {
        saveView: { value: view },
        latestSaveToken: { get: function () { return session() ? session().latestSaveToken : 0; } },
        settledSaveToken: { get: function () { return session() ? session().settledSaveToken : 0; } },
        drafting: { get: function () { return view().drafting; } },
        saveError: { get: function () { return view().error; } },
        pendingSave: { get: function () { return view().saving; } },
    });
}

async function runSaveGenerationRace() {
    const pending = [];
    installDurableSave(pending);
    sandbox.fetchWorkDetails = function () {
        return Promise.resolve(null);
    };
    sandbox.prksWorkspaceRefreshTabStatus = function () {};
    sandbox.window.prksWorkspaceRefreshTabStatus = sandbox.prksWorkspaceRefreshTabStatus;

    const ctxS = prksEnsureTabContext('notes-save');
    ctxS.mounted = true;
    ctxS.tabId = 'notes-save';
    ctxS.setEntity('work', { id: 'W-save' });
    const statusEl = { innerText: '', dataset: {} };
    ctxS.query = function () {
        return statusEl;
    };
    const notes = withSession({
        editor: {
            value: function () {
                return 'note';
            },
        },
        workId: 'W-save',
    }, ctxS);
    ctxS.registerResource(ctxS.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} });

    sandbox.prksWorkNotesMarkEdit(notes);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    assertEq('A save token', notes.latestSaveToken, 1);
    assertEq('A pending after enqueue', notes.latestSaveToken > notes.settledSaveToken, true);
    assertEq('one delayed mutation', pending.length, 1);

    sandbox.prksWorkNotesMarkEdit(notes);
    assertEq('edit while A in flight drafts', notes.drafting, true);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    assertEq('B save token newest', notes.latestSaveToken, 2);
    assertEq('two delayed mutations', pending.length, 2);

    pending[0]({ code: 'saved' });
    await tick();
    assertEq('stale A does not settle newest', notes.settledSaveToken, 0);
    assertEq('stale A leaves pending', notes.latestSaveToken > notes.settledSaveToken, true);
    assert('status after stale A still busy', !!(notes.drafting || notes.latestSaveToken > notes.settledSaveToken));
    assertEq('stale A does not mark saved', statusEl.innerText === 'All changes saved', false);

    pending[1]({ code: 'saved' });
    await tick();
    assertEq('B settles newest', notes.settledSaveToken, 2);
    assertEq('B clears pending', notes.latestSaveToken > notes.settledSaveToken, false);
    assertEq('B clears drafting', notes.drafting, false);
    assertEq('B clears error', notes.saveError, false);
    assertEq('newest success status', statusEl.innerText, 'All changes saved');

    sandbox.prksWorkNotesMarkEdit(notes);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    sandbox.prksWorkNotesMarkEdit(notes);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    assertEq('retry queued two more', pending.length, 4);
    pending[2]({ code: 'failed' });
    await tick();
    assertEq('stale failure ignored', notes.saveError, false);
    assertEq('stale failure does not settle B', notes.settledSaveToken, 2);
    pending[3]({ code: 'saved' });
    await tick();
    assertEq('newest retry settled', notes.settledSaveToken, 4);
    assertEq('newest retry not error', notes.saveError, false);

    const dup = withSession({
        editor: {
            value: function () {
                return 'same';
            },
        },
    }, ctxS);
    ctxS.registerResource(ctxS.resourceTicket(), { kind: 'workNotes', value: dup, suspendable: true, dispose: function () {} });
    statusEl.innerText = '';
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    const tokenA = dup.latestSaveToken;
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-save');
    const tokenB = dup.latestSaveToken;
    assertEq('same-generation duplicate reuses token', tokenA, tokenB);
    assertEq('same-generation token stays newest', dup.latestSaveToken, tokenB);
    assertEq('same-generation sends one save', pending.length, 5);
    pending[4]({ code: 'saved' });
    await tick();
    assertEq('same-generation request settled', dup.settledSaveToken, tokenB);
    assertEq('same-generation idle pending', dup.latestSaveToken > dup.settledSaveToken, false);
    assertEq('same-generation idle drafting', dup.drafting, false);
    assertEq('same-generation success status', statusEl.innerText, 'All changes saved');
    assertEq('committed transient draft overlays stale overlapping GET', sandbox.prksResearchNotesTextForWork('W-save', 'OLD', ctxS), 'same');
    assertEq('matching server response observes committed transient text', sandbox.prksResearchNotesTextForWork('W-save', 'same', ctxS), 'same');
    assertEq('observed committed draft no longer masks later server text', sandbox.prksResearchNotesTextForWork('W-save', 'SERVER-NEXT', ctxS), 'SERVER-NEXT');

    sandbox.prksResetResearchDraftsForTest();
    let newestText = 'older';
    const newerDraft = withSession({
        workId: 'W-newer-draft',
        editor: { value: function () { return newestText; } },
    }, ctxS);
    ctxS.setEntity('work', { id: 'W-newer-draft' });
    ctxS.registerResource(ctxS.resourceTicket(), { kind: 'workNotes', value: newerDraft, suspendable: true, dispose: function () {} });
    sandbox.prksWorkNotesMarkEdit(newerDraft, 'W-newer-draft', newestText, ctxS);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-newer-draft');
    newestText = 'newest';
    sandbox.prksWorkNotesMarkEdit(newerDraft, 'W-newer-draft', newestText, ctxS);
    pending[5]({ code: 'failed' });
    await tick();
    assertEq('failed older save keeps newer unsent edit drafting', newerDraft.drafting, true);
    assertEq('failed older save does not mark newer edit error', newerDraft.saveError, false);
    assertEq('failed older save leaves drafting status', statusEl.innerText, 'Drafting...');
    sandbox.prksEnqueueWorkResearchNotesSave(ctxS, 'W-newer-draft');
    pending[6]({ code: 'saved' });
    await tick();
    assertEq('newer edit settles after older failure', newerDraft.drafting, false);
    assertEq('newer edit success clears error', newerDraft.saveError, false);
}

/* Regression: a Research Notes save started while a PDF Work is mounted must finish
 * coherently after the Work becomes warm-suspended (tab switched away before the save
 * resolves). Warm suspension must not pause or orphan the in-flight save. */
async function runWarmSaveSettlement() {
    const pending = [];
    installDurableSave(pending);
    sandbox.fetchWorkDetails = function () {
        throw new Error('ACK does not GET Work details');
    };
    sandbox.prksWorkspaceRefreshTabStatus = function () {};
    sandbox.window.prksWorkspaceRefreshTabStatus = sandbox.prksWorkspaceRefreshTabStatus;

    const ctxWarm = prksEnsureTabContext('warm-notes-a');
    ctxWarm.mounted = true;
    ctxWarm.suspended = false;
    ctxWarm.tabId = 'warm-notes-a';
    const statusEl = { innerText: '', dataset: {} };
    ctxWarm.query = function () {
        return statusEl;
    };
    ctxWarm.setEntity('work', { id: 'W-warm-a', research_refs: [] });
    const notes = withSession({
        editor: {
            value: function () {
                return 'warm note';
            },
        },
    }, ctxWarm);
    ctxWarm.registerResource(ctxWarm.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} });

    sandbox.prksWorkNotesMarkEdit(notes, 'W-warm-a', 'warm note', ctxWarm);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxWarm, 'W-warm-a');
    assertEq('warm-save issued while mounted', pending.length, 1);
    assertEq('warm-save status shows Saving while mounted', statusEl.innerText, 'Saving...');

    /* Switch to another Work: A becomes warm-suspended before the save resolves. */
    ctxWarm.mounted = false;
    ctxWarm.suspended = true;

    pending[0]({ code: 'saved' });
    await tick();
    await tick();

    assert('A remains suspended after warm settle', ctxWarm.suspended);
    assertEq('A is not remounted by save settlement', ctxWarm.mounted, false);
    assertEq('workNotes resource settles while warm', notes.settledSaveToken, notes.latestSaveToken);
    assertEq('warm preserved status settles to saved', statusEl.innerText, 'All changes saved');

    /* Resume A: same DOM root reused, status already correct, no rerender needed. */
    ctxWarm.mounted = true;
    ctxWarm.suspended = false;
    assertEq('resumed status remains saved (no stale Saving...)', statusEl.innerText, 'All changes saved');
}

/* Regression: a Research Notes save that fails while its Work is warm-suspended must
 * settle the preserved editor status to an error state, and resuming the Work must not
 * revert that to a stale "Saving..." status. */
async function runWarmSaveErrorSettlement() {
    const pending = [];
    installDurableSave(pending);
    sandbox.fetchWorkDetails = function () {
        return Promise.resolve(null);
    };
    sandbox.prksWorkspaceRefreshTabStatus = function () {};
    sandbox.window.prksWorkspaceRefreshTabStatus = sandbox.prksWorkspaceRefreshTabStatus;

    const ctxWarmErr = prksEnsureTabContext('warm-notes-err');
    ctxWarmErr.mounted = true;
    ctxWarmErr.suspended = false;
    ctxWarmErr.tabId = 'warm-notes-err';
    const statusEl = { innerText: '', dataset: {} };
    ctxWarmErr.query = function () {
        return statusEl;
    };
    ctxWarmErr.setEntity('work', { id: 'W-warm-err', research_refs: [] });
    const notes = withSession({
        editor: {
            value: function () {
                return 'warm error note';
            },
        },
    }, ctxWarmErr);
    ctxWarmErr.registerResource(ctxWarmErr.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} });

    sandbox.prksWorkNotesMarkEdit(notes, 'W-warm-err', 'warm error note', ctxWarmErr);
    sandbox.prksEnqueueWorkResearchNotesSave(ctxWarmErr, 'W-warm-err');
    assertEq('warm-error save issued', pending.length, 1);

    ctxWarmErr.mounted = false;
    ctxWarmErr.suspended = true;

    pending[0](new Error('network down'));
    await tick();
    await tick();

    assert('warm error context remains suspended', ctxWarmErr.suspended);
    assertEq('warm error marks workNotes.saveError', notes.saveError, true);
    assertEq('warm error preserved status text', statusEl.innerText, 'Error saving changes');

    ctxWarmErr.mounted = true;
    ctxWarmErr.suspended = false;
    assertEq('resumed error status does not revert to Saving...', statusEl.innerText, 'Error saving changes');
}

function runDebounceBookkeeping() {
    const fakeTimers = [];
    let nextTid = 1000;
    sandbox.setTimeout = function (fn, ms) {
        const id = ++nextTid;
        fakeTimers.push({ id: id, fn: fn, ms: ms, cleared: false });
        return id;
    };
    sandbox.clearTimeout = function (id) {
        for (let i = 0; i < fakeTimers.length; i++) {
            if (fakeTimers[i].id === id) fakeTimers[i].cleared = true;
        }
    };

    let saves = 0;
    sandbox.prksWorkNoteObserved = function () {
        return { value: '', revision: 0 };
    };
    sandbox.prksWorkNoteEditRevision = function (base) { return base.revision; };
    sandbox.prksRefreshPendingWorkNotes = async function () { return []; };
    sandbox.prksWorkNoteOperations = function () { return []; };
    sandbox.prksSaveWorkNoteDurably = function () {
        assertEq('timer key gone at save', ctxD.timers.has('saveNotesTimeout'), false);
        saves += 1;
        return Promise.resolve({ code: 'saved' });
    };

    const ctxD = prksEnsureTabContext('notes-debounce');
    ctxD.mounted = true;
    ctxD.tabId = 'notes-debounce';
    ctxD.setEntity('work', { id: 'W-debounce' });
    const statusEl = { innerText: '', dataset: {} };
    ctxD.query = function () {
        return statusEl;
    };
    const notes = withSession({
        editor: {
            value: function () {
                return 'debounced';
            },
        },
    }, ctxD);
    ctxD.registerResource(ctxD.resourceTicket(), { kind: 'workNotes', value: notes, suspendable: true, dispose: function () {} });

    sandbox.prksWorkNotesMarkEdit(notes);
    sandbox.prksScheduleWorkResearchNotesSave(ctxD, 'W-debounce');
    assertEq('debounce timer key exists', ctxD.timers.has('saveNotesTimeout'), true);
    assertEq('debounce delay', fakeTimers.length === 1 && fakeTimers[0].ms, 2000);
    assertEq('no save before fire', saves, 0);

    fakeTimers[0].fn();
    assertEq('timer key removed before enqueue', ctxD.timers.has('saveNotesTimeout'), false);
    assertEq('exactly one save after fire', saves, 1);

    sandbox.prksFlushPendingWorkResearchNotes(ctxD);
    assertEq('flush after fire does not save again', saves, 1);
}

function testResearchPickerRanking() {
    const mentions = Array.from({ length: 42 }, (_, index) => ({ label: 'West marsh ' + index }));
    const rows = [...mentions, { label: 'Marsh grass' }, { label: 'Marsh' }];
    const matches = sandbox.prksResearchPickerMatches(rows, 'marsh');
    assertEq('picker caps results after ranking', matches.length, 40);
    assertEq('exact name beats an earlier mention outside the cap', matches[0].label, 'Marsh');
    assertEq('prefix beats earlier mentions', matches[1].label, 'Marsh grass');
    assertEq('mention order is stable', matches[2].label, 'West marsh 0');
    assertEq('blank search keeps source order', sandbox.prksResearchPickerMatches(rows, '')[0].label, 'West marsh 0');
    const folded = sandbox.prksResearchPickerMatches([{ label: 'Strassenbau' }, { label: 'Straße' }], sandbox.prksNameFilterKey('STRASSE'));
    assertEq('the name key folds case and ß before ranking', folded.map((row) => row.label).join('|'), 'Straße|Strassenbau');
    const accents = sandbox.prksResearchPickerMatches(['Škola', 'Skola', 'Skolastika'].map((label) => ({ label })), 'skola');
    assertEq('names match without accents, the spelling typed first', accents.map((row) => row.label).join('|'), 'Skola|Škola|Skolastika');
    assertEq('aliases remain searchable', sandbox.prksResearchPickerMatches([{ label: 'Shore', haystack: 'coast' }], 'coast').length, 1);
}

function runHorizontalSplitterCleanup() {
    const ctx = prksEnsureTabContext('notes-pointer');
    const ws = makeWorkspace('W-pointer');
    ctx.root = makeRoot(ws);
    ctx.mounted = true;
    ctx.query = function (sel) { return ctx.root.querySelector(sel); };
    sandbox.setupWorkNotesSplitResize(ctx, 'W-pointer');
    const down = {
        button: 0,
        pointerId: 41,
        clientX: 0,
        clientY: 100,
        preventDefault: function () {},
        stopPropagation: function () {},
    };
    ws._classes.add('work-workspace--side');
    ws._classes.add('work-workspace--notes-collapsed');
    const width = ws._vars['--work-notes-width'];
    ws._handle.dispatch('pointerdown', down);
    assertEq('collapsed rail cannot start dragging', (documentListeners.pointermove || []).length, 0);
    ws._handle.dispatch('keydown', { key: 'ArrowLeft', preventDefault: function () {} });
    assertEq('collapsed rail preserves the expanded width', ws._vars['--work-notes-width'], width);
    ws._classes.delete('work-workspace--notes-collapsed');
    ws._classes.delete('work-workspace--side');
    ws._handle.dispatch('pointerdown', down);
    assertEq('horizontal pointer drag adds document move listener', (documentListeners.pointermove || []).length, 1);
    assert('horizontal pointer drag class set', ws._handle.classList.contains('dragging'));
    sandbox.document.dispatch('pointercancel', { pointerId: 41 });
    assertEq('pointercancel removes document move listener', (documentListeners.pointermove || []).length, 0);
    assert('pointercancel clears dragging class', !ws._handle.classList.contains('dragging'));

    ws._handle.dispatch('pointerdown', Object.assign({}, down, { pointerId: 42 }));
    assertEq('second pointer drag armed', (documentListeners.pointermove || []).length, 1);
    ctx.unmount('park');
    assertEq('TabContext teardown removes active pointer listener', (documentListeners.pointermove || []).length, 0);
    assert('TabContext teardown clears dragging class', !ws._handle.classList.contains('dragging'));
    sandbox.document.dispatch('pointermove', { clientY: 1, preventDefault: function () {} });
    assertEq('post-unmount pointer move cannot alter detached height', ws._vars['--work-notes-height'], '320px');
}

function runSplitFollowsTheViewport() {
    prksDestroyAllTabContexts();
    const before = observers.length;
    const mounted = ['notes-view-a', 'notes-view-b'].map(function (id) {
        const ctx = prksEnsureTabContext(id);
        const ws = makeWorkspace(id);
        ctx.root = makeRoot(ws);
        ctx.mounted = true;
        ctx.query = function (sel) { return ctx.root.querySelector(sel); };
        sandbox.setupWorkNotesSplitResize(ctx, id);
        return { ctx: ctx, ws: ws };
    });
    assertEq('each notes split watches its size', observers.length, before + 2);
    assertEq('one resize listener serves the page', (windowListeners.resize || []).length, 1);
    mounted.forEach(function (one) { one.ws.clientWidth = 500; });
    windowListeners.resize[0]();
    mounted.forEach(function (one) {
        assert('a narrower window turns the notes of ' + one.ctx.tabId + ' into a drawer', one.ws._classes.has('work-workspace--notes-drawer'));
        one.ctx.unmount('park');
    });
    assertEq('a parked tab watches nothing', observers.length, before);
}

function runNotesAnchorIsNotABox() {
    const css = fs.readFileSync(path.join(rootDir, 'frontend/css/style.css'), 'utf8');
    const anchorAt = css.indexOf('[data-prks-role="work-research-notes-anchor"]');
    assert('notes anchor rule exists', anchorAt !== -1);
    const block = css.slice(anchorAt, css.indexOf('}', anchorAt));
    assert('notes anchor is display contents', /display:\s*contents/.test(block));
    const shellSrc = fs.readFileSync(
        path.join(rootDir, 'frontend-app/src/features/work/WorkMainSurface.vue'),
        'utf8',
    );
    const shellAt = shellSrc.indexOf('data-prks-role="work-research-notes-anchor"');
    assert('the shell holds the anchor of the notes pane', shellAt !== -1);
}

(async function () {
    try {
        runNotesAnchorIsNotABox();
        await runSaveGenerationRace();
        await runWarmSaveSettlement();
        await runWarmSaveErrorSettlement();
        runDebounceBookkeeping();
        testResearchPickerRanking();
        runHorizontalSplitterCleanup();
        runSplitFollowsTheViewport();
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
    prksDestroyAllTabContexts();
    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' Work notes layout isolation checks passed');
})();
