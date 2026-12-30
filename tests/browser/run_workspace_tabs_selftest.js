#!/usr/bin/env node
'use strict';

const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
require(path.join(rootDir, 'frontend/js/i18n.js'));
const nav = require(path.join(rootDir, 'frontend/js/navigation.js'));
const model = require(path.join(rootDir, 'frontend/js/workspace-model.js'));
const tree = require(path.join(rootDir, 'frontend/js/workspace-tree.js'));
const persist = require(path.join(rootDir, 'frontend/js/workspace-persistence.js'));
const wsApi = require(path.join(rootDir, 'frontend/js/workspace-tabs.js'));
globalThis.prksTabLeave = require(path.join(rootDir, 'frontend/js/tab-leave.js'));

const { createPrksWorkspaceTabs, prksWorkspaceNavigationIntent } = wsApi;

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

function jsonClone(v) {
    return JSON.parse(JSON.stringify(v));
}

function assertPersistable(name, snap) {
    const serialized = persist.prksSerializeWorkspaceSnapshot(snap);
    const valid = serialized && persist.prksValidateWorkspaceSnapshot(JSON.parse(JSON.stringify(serialized)));
    assert(name, !!valid);
}

function labeledId(id, labels) {
    const keys = Object.keys(labels);
    for (let i = 0; i < keys.length; i++) {
        if (labels[keys[i]] === id) return keys[i];
    }
    return id == null ? null : String(id);
}

function labeledTree(node, labels) {
    if (!node) return null;
    if (node.type === 'split') {
        return {
            type: 'split',
            first: labeledTree(node.first, labels),
            second: labeledTree(node.second, labels),
        };
    }
    return { tabId: labeledId(node.tabId, labels) };
}

function closeOutcome(h, labels) {
    const snap = h.ws.snapshot();
    const mounted = {};
    const keys = Object.keys(labels);
    for (let i = 0; i < keys.length; i++) mounted[keys[i]] = h.isMounted(labels[keys[i]]);
    return JSON.stringify({
        main: labeledId(snap.mainTabId, labels),
        focus: labeledId(snap.focusedTabId, labels),
        mode: snap.mode,
        tree: labeledTree(snap.secondaryTree, labels),
        url: h.hist.getHash(),
        tabs: snap.tabs.map(function (tab) { return labeledId(tab.id, labels); }),
        mounted: mounted,
        destroyed: h.life.destroy.map(function (id) { return labeledId(id, labels); }),
    });
}

function closeShellSlice(h, labels, from) {
    return JSON.stringify(h.published.slice(from).map(function (entry) {
        return { tabId: labeledId(entry.tabId, labels), title: entry.title || '' };
    }));
}

function assertSecondaryLeavesTileable(name, snap) {
    const ids = tree.collectLeafTabIds(snap.secondaryTree);
    let ok = true;
    for (let i = 0; i < ids.length; i++) {
        const tab = snap.tabs.find(function (t) { return t.id === ids[i]; });
        if (!tab || tab.id === snap.mainTabId || !nav.prksRouteSupportsTile(tab.route)) {
            ok = false;
            break;
        }
    }
    assert(name, ok);
}

function uniqueTabIds(snap) {
    const ids = snap.tabs.map(function (t) { return t.id; });
    return new Set(ids).size === ids.length;
}

function makeHistory(initialHash) {
    let hash = initialHash;
    let href = 'http://127.0.0.1/' + initialHash;
    let state = null;
    const entries = [{ hash: hash, href: href, state: null }];
    let index = 0;
    let pushes = 0;
    let replaces = 0;
    return {
        getHash: function () {
            return hash;
        },
        getHref: function () {
            return href;
        },
        getState: function () {
            return state;
        },
        pushState: function (s, url) {
            pushes += 1;
            index += 1;
            entries.length = index;
            const u = new URL(url);
            hash = u.hash;
            href = url;
            state = s;
            entries.push({ hash: hash, href: href, state: jsonClone(s) });
        },
        replaceState: function (s, url) {
            replaces += 1;
            if (url) {
                const u = new URL(url);
                hash = u.hash;
                href = url;
            }
            state = s;
            entries[index] = { hash: hash, href: href, state: s == null ? null : jsonClone(s) };
        },
        setLocation: function (nextHash, nextState) {
            hash = nextHash;
            href = 'http://127.0.0.1/' + nextHash;
            if (arguments.length > 1) state = nextState;
        },
        stats: function () {
            return { pushes: pushes, replaces: replaces, index: index, length: entries.length };
        },
        back: function () {
            if (index <= 0) return false;
            index -= 1;
            hash = entries[index].hash;
            href = entries[index].href;
            state = entries[index].state == null ? null : jsonClone(entries[index].state);
            return true;
        },
        forward: function () {
            if (index >= entries.length - 1) return false;
            index += 1;
            hash = entries[index].hash;
            href = entries[index].href;
            state = entries[index].state == null ? null : jsonClone(entries[index].state);
            return true;
        },
        entries: entries,
    };
}

function fingerprint(h) {
    return JSON.stringify({
        snap: h.ws.snapshot(),
        hash: h.hist.getHash(),
        stats: h.hist.stats(),
        renders: h.renders.length,
    });
}

function makeHarness(opts) {
    opts = opts || {};
    const hist = makeHistory(opts.hash || '#/folders');
    const renders = [];
    const published = [];
    const announcements = [];
    const life = { mount: [], park: [], destroy: [], warmPark: [], warmResume: [], panel: [] };
    const mounted = Object.create(null);
    const warm = Object.create(null);
    let canLeave = true;
    let canLeaveCalls = 0;
    let lastLeaveTabId = null;
    let lastLeaveHash = null;
    let canLeaveFn = null;
    const leaveCallLog = [];
    let titleGenOk = null;
    const ws = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTabIcon: nav.prksRouteTabIcon,
        homeHash: '#/folders',
        historyAdapter: hist,
        supportsTile: nav.prksRouteSupportsTile,
        canLeave: opts.productionLeave
            ? undefined
            : function (tabId, nextHash) {
                  canLeaveCalls += 1;
                  lastLeaveTabId = tabId || null;
                  lastLeaveHash = nextHash || null;
                  leaveCallLog.push({ tabId: lastLeaveTabId, hash: lastLeaveHash });
                  if (canLeaveFn) return canLeaveFn(tabId, nextHash);
                  return canLeave;
              },
        isRouteGenCurrent: function (g) {
            if (titleGenOk == null) return true;
            return g === titleGenOk;
        },
        renderRoute: function (options) {
            renders.push(options || {});
            if (typeof opts.onRender === 'function') return opts.onRender(options);
        },
        announce: function (title, kind) {
            announcements.push({ title: title == null ? '' : String(title), kind: kind || '' });
        },
        publishMainShell: function (tabId, title) {
            published.push({ tabId: tabId, title: title || '' });
        },
        onMountContext: function (tabId) {
            life.mount.push(tabId);
            mounted[tabId] = true;
        },
        onParkContext: function (tabId) {
            life.park.push(tabId);
            delete mounted[tabId];
        },
        onDestroyContext: function (tabId) {
            life.destroy.push(tabId);
            delete mounted[tabId];
            delete warm[tabId];
        },
        warmParkContext: opts.enableWarm
            ? function (tabId) {
                  life.warmPark.push(tabId);
                  warm[tabId] = true;
                  return true;
              }
            : undefined,
        resumeWarmContext: opts.enableWarm
            ? function (tabId) {
                  if (!warm[tabId]) return false;
                  delete warm[tabId];
                  life.warmResume.push(tabId);
                  return true;
              }
            : undefined,
        refreshFocusedPanel: function () { life.panel.push(ws.snapshot().focusedTabId); },
        onChange: function () {
            if (typeof opts.onChange === 'function') opts.onChange();
        },
        onTabsClosed: opts.onTabsClosed,
        recordTitle: opts.recordTitle,
    });
    ws.bootstrap(opts.hash || '#/folders');
    return {
        ws: ws,
        hist: hist,
        renders: renders,
        published: published,
        announcements: announcements,
        life: life,
        mountedCount: function () {
            return Object.keys(mounted).length;
        },
        isMounted: function (tabId) {
            return !!mounted[tabId];
        },
        setCanLeave: function (v) {
            canLeave = v;
            canLeaveFn = null;
        },
        setCanLeaveFn: function (fn) {
            canLeaveFn = fn;
        },
        canLeaveCalls: function () {
            return canLeaveCalls;
        },
        leaveCallLog: function () {
            return leaveCallLog.slice();
        },
        setTitleGen: function (g) {
            titleGenOk = g;
        },
        lastLeaveTabId: function () {
            return lastLeaveTabId;
        },
        lastLeaveHash: function () {
            return lastLeaveHash;
        },
    };
}

async function run() {
    record('exports createPrksWorkspaceTabs', typeof createPrksWorkspaceTabs === 'function', '');
    record('exports intent helper', typeof prksWorkspaceNavigationIntent === 'function', '');

    assertEq('intent current', prksWorkspaceNavigationIntent({ button: 0 }), 'current');
    assertEq('intent ctrl', prksWorkspaceNavigationIntent({ button: 0, ctrlKey: true }), 'background');
    assertEq('intent meta', prksWorkspaceNavigationIntent({ button: 0, metaKey: true }), 'background');
    assertEq('intent middle', prksWorkspaceNavigationIntent({ button: 1 }), 'background');
    assertEq('intent shift ignore', prksWorkspaceNavigationIntent({ button: 0, shiftKey: true }), 'ignore');
    assertEq('intent alt tile', prksWorkspaceNavigationIntent({ button: 0, altKey: true }), 'tile');

    const boot = makeHarness({ hash: '#/folders' });
    const snap0 = boot.ws.snapshot();
    assertEq('bootstrap tab count', snap0.tabs.length, 1);
    assert('mainTabId exists', !!snap0.mainTabId);
    assertEq('focused == main', snap0.focusedTabId, snap0.mainTabId);
    assertEq('mode stacked', snap0.mode, 'stacked');
    assertEq('secondaryTree null', snap0.secondaryTree, null);
    assertEq('version 1', snap0.version, 1);
    assertEq('bootstrap no render', boot.renders.length, 0);
    assertEq('home route', snap0.tabs[0].route, '#/folders');
    assert('snapshot copied tabs', snap0.tabs !== boot.ws.snapshot().tabs);
    assert('bootstrap titleRouteGen key', Object.prototype.hasOwnProperty.call(snap0.tabs[0], 'titleRouteGen'));
    assertEq('bootstrap titleRouteGen null', snap0.tabs[0].titleRouteGen, null);

    await boot.ws.navigate('#/works/W1');
    await boot.ws.navigate('#/people/P1');
    const main = boot.ws.snapshot().tabs.find(function (t) {
        return t.id === boot.ws.snapshot().mainTabId;
    });
    assertEq('history length', main.history.length, 3);
    assertEq('history 0', main.history[0], '#/folders');
    assertEq('history 1', main.history[1], '#/works/W1');
    assertEq('history 2', main.history[2], '#/people/P1');
    assertEq('historyIndex', main.historyIndex, 2);
    assertEq('route person', main.route, '#/people/P1');
    const pushesAfterNav = boot.hist.stats().pushes;
    assert('current nav pushed', pushesAfterNav >= 2);

    await boot.ws.navigate('#/people/P2', { replace: true });
    const mainR = boot.ws.snapshot().tabs.find(function (t) {
        return t.id === boot.ws.snapshot().mainTabId;
    });
    assertEq('replace keeps length', mainR.history.length, 3);
    assertEq('replace current entry', mainR.history[2], '#/people/P2');
    assertEq('replace index', mainR.historyIndex, 2);

    const bg = makeHarness();
    await bg.ws.navigate('#/folders');
    const rendersBefore = bg.renders.length;
    const mainBefore = bg.ws.snapshot().mainTabId;
    const hrefBefore = bg.hist.getHref();
    const pushesBefore = bg.hist.stats().pushes;
    await bg.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    const snapBg = bg.ws.snapshot();
    assertEq('background tab +1', snapBg.tabs.length, 2);
    assertEq('background main unchanged', snapBg.mainTabId, mainBefore);
    assertEq('background no extra render', bg.renders.length, rendersBefore);
    assertEq('background href unchanged', bg.hist.getHref(), hrefBefore);
    assertEq('background no push', bg.hist.stats().pushes, pushesBefore);
    assertEq('parked title loading', snapBg.tabs[1].title, 'Work');

    const fg = makeHarness();
    await fg.ws.navigate('#/folders');
    const rendersFg = fg.renders.length;
    const pushesFg = fg.hist.stats().pushes;
    const replacesFg = fg.hist.stats().replaces;
    await fg.ws.navigate('#/works/WB', { target: 'new-tab', activate: true });
    const snapFg = fg.ws.snapshot();
    assertEq('foreground tabs', snapFg.tabs.length, 2);
    assertEq('foreground new is main', snapFg.tabs[1].id, snapFg.mainTabId);
    assertEq('focused == main fg', snapFg.focusedTabId, snapFg.mainTabId);
    assertEq('foreground render +1', fg.renders.length, rendersFg + 1);
    assertEq('foreground no extra push', fg.hist.stats().pushes, pushesFg);
    assert('foreground replaced', fg.hist.stats().replaces > replacesFg);
    assertEq('url is work', fg.hist.getHash(), '#/works/WB');

    const act = makeHarness();
    await act.ws.navigate('#/works/WA');
    await act.ws.navigate('#/people/PB', { target: 'new-tab', activate: false });
    await act.ws.navigate('#/concepts/C1', { target: 'new-tab', activate: false });
    const orderBefore = act.ws.snapshot().tabs.map(function (t) {
        return t.id;
    });
    const rendersAct = act.renders.length;
    const pushesAct = act.hist.stats().pushes;
    const cId = act.ws.snapshot().tabs[2].id;
    await act.ws.activateTab(cId);
    const snapAct = act.ws.snapshot();
    assertEq('activate C main', snapAct.mainTabId, cId);
    assertEq('activate C focused', snapAct.focusedTabId, cId);
    assertEq(
        'order unchanged',
        snapAct.tabs.map(function (t) {
            return t.id;
        }).join(','),
        orderBefore.join(',')
    );
    assertEq('activate rendered', act.renders.length, rendersAct + 1);
    assertEq('activate no push', act.hist.stats().pushes, pushesAct);
    const lastRender = act.renders[act.renders.length - 1];
    assert('activate workspaceSwitch', lastRender && lastRender.workspaceSwitch === true);

    const cl = makeHarness();
    await cl.ws.navigate('#/works/WA');
    await cl.ws.navigate('#/people/PB', { target: 'new-tab', activate: false });
    await cl.ws.navigate('#/concepts/C1', { target: 'new-tab', activate: true });
    const ids = cl.ws.snapshot().tabs.map(function (t) {
        return t.id;
    });
    const parked = ids[1];
    const rendersCl = cl.renders.length;
    const mainCl = cl.ws.snapshot().mainTabId;
    await cl.ws.closeTab(parked);
    assertEq('close parked count', cl.ws.snapshot().tabs.length, 2);
    assertEq('close parked main', cl.ws.snapshot().mainTabId, mainCl);
    assertEq('close parked no render', cl.renders.length, rendersCl);

    const clm = makeHarness();
    await clm.ws.navigate('#/works/A');
    await clm.ws.navigate('#/works/B', { target: 'new-tab', activate: true });
    await clm.ws.navigate('#/works/C', { target: 'new-tab', activate: true });
    const tabsM = clm.ws.snapshot().tabs;
    const aId = tabsM[0].id;
    const bId = tabsM[1].id;
    const cId2 = tabsM[2].id;
    await clm.ws.activateTab(bId);
    await clm.ws.closeTab(bId);
    const afterB = clm.ws.snapshot();
    assertEq('close main → right', afterB.mainTabId, cId2);
    assertEq('remaining A', afterB.tabs[0].id, aId);
    assertEq('remaining C', afterB.tabs[1].id, cId2);

    const last = makeHarness();
    const only = last.ws.snapshot().mainTabId;
    const onlyPlan = model.planCloseTab({
        version: 1,
        mode: 'stacked',
        mainTabId: 'only',
        focusedTabId: 'only',
        secondaryTree: null,
        mainSplitRatio: 0.58,
        tabs: [{ id: 'only', route: '#/folders', title: 'Folders', icon: 'folder', history: ['#/folders'], historyIndex: 0 }],
    }, 'only', null);
    assertEq('one-tab close needsHomeTab', onlyPlan.needsHomeTab, true);
    assertEq('one-tab close is not success', onlyPlan.ok, false);
    const closedLast = await last.ws.closeTab(only);
    assert('final close accepted', closedLast === true);
    const snapLast = last.ws.snapshot();
    assertEq('final close one tab', snapLast.tabs.length, 1);
    assertEq('final close home', snapLast.tabs[0].route, '#/folders');
    assert('final close new id', snapLast.mainTabId !== only);

    const leave = makeHarness();
    await leave.ws.navigate('#/works/WA');
    await leave.ws.navigate('#/people/P', { target: 'new-tab', activate: false });
    const frozen = jsonClone(leave.ws.snapshot());
    const hrefLeave = leave.hist.getHref();
    const rendersLeave = leave.renders.length;
    leave.setCanLeave(false);
    const parkedId = leave.ws.snapshot().tabs[1].id;
    await leave.ws.activateTab(parkedId);
    await leave.ws.closeTab(leave.ws.snapshot().mainTabId);
    await leave.ws.navigate('#/concepts/C9');
    assertEq('leave cancel main', leave.ws.snapshot().mainTabId, frozen.mainTabId);
    assertEq('leave cancel tabs', leave.ws.snapshot().tabs.length, frozen.tabs.length);
    assertEq('leave cancel href', leave.hist.getHref(), hrefLeave);
    assertEq('leave cancel no render', leave.renders.length, rendersLeave);

    const asyncLeave = makeHarness({ hash: '#/people/PA' });
    let resolveAsyncLeave = null;
    asyncLeave.setCanLeave(new Promise(function (resolve) { resolveAsyncLeave = resolve; }));
    const asyncLeaveBefore = fingerprint(asyncLeave);
    const asyncNavigation = asyncLeave.ws.navigate('#/people/PB');
    await Promise.resolve();
    assertEq('async leave keeps state while pending', fingerprint(asyncLeave), asyncLeaveBefore);
    resolveAsyncLeave(false);
    const asyncRejected = await asyncNavigation;
    assertEq('async leave rejected result', asyncRejected, false);
    assertEq('async leave rejected state unchanged', fingerprint(asyncLeave), asyncLeaveBefore);

    let acceptAsyncLeave = null;
    asyncLeave.setCanLeave(new Promise(function (resolve) { acceptAsyncLeave = resolve; }));
    const rendersBeforeAsyncAccept = asyncLeave.renders.length;
    const acceptedNavigation = asyncLeave.ws.navigate('#/people/PB');
    await Promise.resolve();
    assertEq('async leave does not render before acceptance', asyncLeave.renders.length, rendersBeforeAsyncAccept);
    acceptAsyncLeave(true);
    const asyncAccepted = await acceptedNavigation;
    assert('async leave accepted result', asyncAccepted !== false);
    assertEq('async leave renders after acceptance', asyncLeave.renders.length, rendersBeforeAsyncAccept + 1);
    assertEq('async leave applies route after acceptance', asyncLeave.ws.snapshot().tabs[0].route, '#/people/PB');

    const deniedNew = makeHarness({ hash: '#/works/WA' });
    deniedNew.setCanLeave(false);
    const deniedSnap = jsonClone(deniedNew.ws.snapshot());
    const deniedHref = deniedNew.hist.getHref();
    const deniedPushes = deniedNew.hist.stats().pushes;
    const deniedReplaces = deniedNew.hist.stats().replaces;
    const deniedRenders = deniedNew.renders.length;
    const deniedLeaveCalls = deniedNew.canLeaveCalls();
    const deniedResult = await deniedNew.ws.navigate('#/people/P1', {
        target: 'new-tab',
        activate: true,
    });
    const deniedAfter = deniedNew.ws.snapshot();
    assertEq('activated new-tab denied result', deniedResult, false);
    assertEq('activated new-tab denied tab count', deniedAfter.tabs.length, deniedSnap.tabs.length);
    assertEq('activated new-tab denied main', deniedAfter.mainTabId, deniedSnap.mainTabId);
    assertEq('activated new-tab denied focused', deniedAfter.focusedTabId, deniedSnap.focusedTabId);
    assertEq('activated new-tab denied href', deniedNew.hist.getHref(), deniedHref);
    assertEq('activated new-tab denied pushes', deniedNew.hist.stats().pushes, deniedPushes);
    assertEq('activated new-tab denied replaces', deniedNew.hist.stats().replaces, deniedReplaces);
    assertEq('activated new-tab denied renders', deniedNew.renders.length, deniedRenders);
    assert('activated new-tab called canLeave', deniedNew.canLeaveCalls() > deniedLeaveCalls);

    const bgDenied = makeHarness({ hash: '#/works/WA' });
    bgDenied.setCanLeave(false);
    const bgDeniedMain = bgDenied.ws.snapshot().mainTabId;
    const bgDeniedFocused = bgDenied.ws.snapshot().focusedTabId;
    const bgDeniedHref = bgDenied.hist.getHref();
    const bgDeniedRenders = bgDenied.renders.length;
    const bgDeniedLeaveCalls = bgDenied.canLeaveCalls();
    const bgDeniedTabs = bgDenied.ws.snapshot().tabs.length;
    const bgDeniedResult = await bgDenied.ws.navigate('#/people/P1', {
        target: 'new-tab',
        activate: false,
    });
    const bgDeniedAfter = bgDenied.ws.snapshot();
    assert('background new-tab while leave denied created tab', !!bgDeniedResult);
    assertEq('background new-tab while leave denied tab count', bgDeniedAfter.tabs.length, bgDeniedTabs + 1);
    assertEq('background new-tab while leave denied parked', bgDeniedAfter.tabs[1].id === bgDeniedAfter.mainTabId, false);
    assertEq('background new-tab while leave denied main', bgDeniedAfter.mainTabId, bgDeniedMain);
    assertEq('background new-tab while leave denied focused', bgDeniedAfter.focusedTabId, bgDeniedFocused);
    assertEq('background new-tab while leave denied href', bgDenied.hist.getHref(), bgDeniedHref);
    assertEq('background new-tab while leave denied renders', bgDenied.renders.length, bgDeniedRenders);
    assertEq('background new-tab did not call canLeave', bgDenied.canLeaveCalls(), bgDeniedLeaveCalls);

    const titles = makeHarness();
    await titles.ws.navigate('#/works/W1', { target: 'new-tab', activate: false });
    assertEq('parked loading title', titles.ws.snapshot().tabs[1].title, 'Work');
    const workTab = titles.ws.snapshot().tabs[1].id;
    await titles.ws.activateTab(workTab);
    const gen = titles.ws.peekRenderGen();
    titles.setTitleGen(gen);
    const okTitle = titles.ws.setResolvedTitle('#/works/W1', 'My Work', gen);
    assert('title publish ok', okTitle);
    assertEq('resolved main title', titles.ws.snapshot().tabs[0] && titles.ws.snapshot().tabs.find(function (t) {
        return t.id === workTab;
    }).title, 'My Work');
    const titledSnap = titles.ws.snapshot();
    assert('snapshot tabs always include titleRouteGen', titledSnap.tabs.every(function (t) {
        return Object.prototype.hasOwnProperty.call(t, 'titleRouteGen');
    }));
    assertEq('resolved titleRouteGen', titledSnap.tabs.find(function (t) {
        return t.id === workTab;
    }).titleRouteGen, gen);
    titles.setTitleGen(gen);
    const stale = titles.ws.setResolvedTitle('#/works/W1', 'Stale Name', gen - 1);
    assert('stale gen rejected', !stale);
    assertEq(
        'stale did not rename',
        titles.ws.snapshot().tabs.find(function (t) {
            return t.id === workTab;
        }).title,
        'My Work'
    );

    const histT = makeHarness();
    await histT.ws.navigate('#/works/W1');
    const wsState = histT.hist.getState() && histT.hist.getState().prksWorkspace;
    assert('history has workspace', !!wsState);
    assertEq('history v', wsState.v, 1);
    assert('history tabId', typeof wsState.tabId === 'string');
    assertEq('history route', wsState.route, '#/works/W1');
    assertEq('history index', wsState.historyIndex, 1);
    assertEq('history keys', Object.keys(wsState).sort().join(','), 'historyIndex,route,tabId,v');

    const pop = makeHarness();
    await pop.ws.navigate('#/works/WA');
    const stateA = jsonClone(pop.hist.getState());
    const hashA = pop.hist.getHash();
    await pop.ws.navigate('#/people/PB', { target: 'new-tab', activate: true });
    const pushesPop = pop.hist.stats().pushes;
    pop.hist.setLocation(hashA, stateA);
    await pop.ws.handlePopState(stateA);
    const snapPop = pop.ws.snapshot();
    assertEq('pop restores A', snapPop.tabs.find(function (t) {
        return t.id === snapPop.mainTabId;
    }).route, '#/works/WA');
    assertEq('pop no push', pop.hist.stats().pushes, pushesPop);

    // A typed address-bar hash adds a browser entry without workspace state.
    const typed = makeHarness();
    await typed.ws.navigate('#/works/WA');
    typed.hist.pushState(null, 'http://127.0.0.1/#/works/WB');
    await typed.ws.handlePopState(null);
    assertEq('typed hash shows B', typed.ws.snapshot().tabs[0].route, '#/works/WB');
    assertEq('typed hash keeps A in tab history', typed.ws.snapshot().tabs[0].history.join(' '), '#/folders #/works/WA #/works/WB');
    const typedRenders = typed.renders.length;
    typed.hist.back();
    await typed.ws.handlePopState(typed.hist.getState());
    assertEq('back after typed hash shows A', typed.ws.snapshot().tabs[0].route, '#/works/WA');
    assertEq('back after typed hash renders A', typed.renders.length, typedRenders + 1);
    assertEq('back after typed hash render hash', typed.renders[typed.renders.length - 1].hash, '#/works/WA');
    typed.hist.forward();
    await typed.ws.handlePopState(typed.hist.getState());
    assertEq('forward after typed hash shows B', typed.ws.snapshot().tabs[0].route, '#/works/WB');

    // A typed hash that names the current route keeps its resolved title.
    const same = makeHarness();
    await same.ws.navigate('#/works/WA');
    const sameTab = same.ws.snapshot().mainTabId;
    same.ws.setResolvedTitleForTab(sameTab, '#/works/WA', 'Resolved A', same.ws.peekRenderGen());
    const sameTitle = same.ws.snapshot().tabs[0].title;
    assertEq('same-route title resolved', sameTitle, 'Resolved A');
    const sameRenders = same.renders.length;
    same.hist.pushState(null, 'http://127.0.0.1/#/works/%57A');
    await same.ws.handlePopState(null);
    assertEq('same-route typed hash keeps title', same.ws.snapshot().tabs[0].title, sameTitle);
    assertEq('same-route typed hash does not render', same.renders.length, sameRenders);

    const stalePop = makeHarness();
    await stalePop.ws.navigate('#/works/WA');
    await stalePop.ws.navigate('#/people/PB', { target: 'new-tab', activate: true });
    const gone = { prksWorkspace: { v: 1, tabId: 'tab-999', route: '#/works/WA', historyIndex: 0 } };
    stalePop.hist.setLocation('#/folders', gone);
    const mainBeforeStale = stalePop.ws.snapshot().mainTabId;
    await stalePop.ws.handlePopState(gone);
    assert('stale tab id safe', !!stalePop.ws.snapshot().mainTabId);
    assertEq('stale keeps a main', typeof stalePop.ws.snapshot().mainTabId, 'string');
    assert('stale did not recreate 999', stalePop.ws.snapshot().tabs.every(function (t) {
        return t.id !== 'tab-999';
    }));
    void mainBeforeStale;

    const src = require('fs').readFileSync(path.join(rootDir, 'frontend/js/workspace-tabs.js'), 'utf8');
    assert('no localStorage persist', src.indexOf('localStorage') === -1);
    assert('no sessionStorage persist', src.indexOf('sessionStorage') === -1);
    assert('stacked mode literal', src.indexOf("'stacked'") !== -1 || src.indexOf('"stacked"') !== -1);
    assert('tiled mode literal', src.indexOf("'tiled'") !== -1 || src.indexOf('"tiled"') !== -1);
    assert('secondaryTree leaf shape', src.indexOf('secondaryTree') !== -1);
    assert('no splitRatio', src.indexOf('splitRatio') === -1);
    /* Structural commands go through the typed workspace model. Batch close and
     * restore validation still call the tree adapter, which delegates to that model. */
    assert('plans splitLeaf through the typed model', src.indexOf('workspaceModelApi.planSplitLeaf(') !== -1);
    assert('delegates removeLeaf to tree module', src.indexOf('root.removeLeaf(') !== -1);
    assert('plans makeMain through the typed model', src.indexOf('workspaceModelApi.planMakeMain(') !== -1);
    assert('delegates normalizeTree to tree module', src.indexOf('root.normalizeTree(') !== -1);
    assert('delegates validateTree to tree module', src.indexOf('root.validateTree(') !== -1);
    assert('snapshot comes from the typed model', src.indexOf('workspaceModelApi.workspaceSnapshot(') !== -1);
    assert('max visible tabs constant', src.indexOf('PRKS_MAX_VISIBLE_TABS') !== -1);

    record('exports prksRouteSupportsTile', typeof nav.prksRouteSupportsTile === 'function', '');
    assert('tile allows work', nav.prksRouteSupportsTile('#/works/W1') === true);
    assert('tile allows person', nav.prksRouteSupportsTile('#/people/P1') === true);
    assert('tile allows concept detail', nav.prksRouteSupportsTile('#/concepts/C1') === true);
    assert('tile allows position detail', nav.prksRouteSupportsTile('#/positions/P1') === true);
    assert('tile allows argument detail', nav.prksRouteSupportsTile('#/arguments/A1') === true);
    assert('tile allows playlist detail', nav.prksRouteSupportsTile('#/playlists/L1') === true);
    assert('tile allows folder detail', nav.prksRouteSupportsTile('#/folders/F1') === true);
    assert('tile rejects folders', nav.prksRouteSupportsTile('#/folders') === false);
    assert('tile rejects search', nav.prksRouteSupportsTile('#/search?q=x') === false);
    assert('tile rejects people list', nav.prksRouteSupportsTile('#/people') === false);
    assert('tile rejects people role list', nav.prksRouteSupportsTile('#/people/role/Author') === false);
    assert('tile rejects processing', nav.prksRouteSupportsTile('#/processing-files') === false);
    assert('tile rejects progress', nav.prksRouteSupportsTile('#/progress') === false);
    assert('tile rejects graph', nav.prksRouteSupportsTile('#/graph') === false);

    {
        const warm = makeHarness({ hash: '#/works/WA', enableWarm: true });
        const tabA = warm.ws.snapshot().mainTabId;
        const tabB = await warm.ws.openTab('#/works/WB', { activate: false });
        const rendersBeforeB = warm.renders.length;
        await warm.ws.activateTab(tabB.id);
        assertEq('cold B activation renders once', warm.renders.length, rendersBeforeB + 1);
        assertEq('ordinary switch warm-parks A', warm.life.warmPark[warm.life.warmPark.length - 1], tabA);
        const rendersBeforeResume = warm.renders.length;
        await warm.ws.activateTab(tabA);
        assertEq('A warm-resumed', warm.life.warmResume[warm.life.warmResume.length - 1], tabA);
        assertEq('warm resume performs no route render', warm.renders.length, rendersBeforeResume);
        assertEq('warm resume makes A Main', warm.ws.snapshot().mainTabId, tabA);
    }

    {
    const tile = makeHarness({ hash: '#/works/WA' });
    const hrefA = tile.hist.getHash();
    const mainA = tile.ws.snapshot().mainTabId;
    const renders0 = tile.renders.length;
    const pushes0 = tile.hist.stats().pushes;
    const opened = [];
    const onTab = tabId => opened.push(tabId, tile.renders.length);
    await tile.ws.navigate('#/works/WB', { target: 'tile', onTab });
    const snapT = tile.ws.snapshot();
    assertEq('first tile mode', snapT.mode, 'tiled');
    assert('first tile leaf', !!(snapT.secondaryTree && snapT.secondaryTree.type === 'leaf'));
    assert('secondary != main', snapT.secondaryTree.tabId !== snapT.mainTabId);
    assertEq('the opener learns the new tab before it renders', JSON.stringify(opened),
        JSON.stringify([snapT.secondaryTree.tabId, renders0]));
    assertEq('main unchanged after tile', snapT.mainTabId, mainA);
    assertEq('focus secondary', snapT.focusedTabId, snapT.secondaryTree.tabId);
    assertEq('url still A', tile.hist.getHash(), hrefA);
    assertEq('tile did not push', tile.hist.stats().pushes, pushes0);
    assertEq('tile rendered secondary', tile.renders.length, renders0 + 1);
    assertEq('tile render tab', tile.renders[tile.renders.length - 1].tabId, snapT.secondaryTree.tabId);

    const focusMainOk = tile.ws.focusTab(mainA);
    assert('focus main ok', focusMainOk === true);
    assertEq('focused main', tile.ws.snapshot().focusedTabId, mainA);
    assertEq('focus did not change main', tile.ws.snapshot().mainTabId, mainA);
    assertEq('focus did not change url', tile.hist.getHash(), hrefA);
    assertEq('focus did not render', tile.renders.length, renders0 + 1);
    const secId = tile.ws.snapshot().secondaryTree.tabId;
    const extraParked = tile.ws.snapshot().tabs.find(function (t) {
        return t.id !== mainA && t.id !== secId;
    });
    assert('focus parked false', tile.ws.focusTab(extraParked ? extraParked.id : 'tab-nope') === false);
    assertEq('focus parked unchanged', tile.ws.snapshot().focusedTabId, mainA);
    tile.ws.focusTab(secId);
    assertEq('focus secondary again', tile.ws.snapshot().focusedTabId, secId);
    assertEq('url still A after secondary focus', tile.hist.getHash(), hrefA);
    assertEq('visible pane focus never mounts', tile.life.mount.length, 2);
    assertEq('visible pane focus never parks', tile.life.park.length, 0);

    const rendersFocus = tile.renders.length;
    const pushesFocus = tile.hist.stats().pushes;
    const replacesFocus = tile.hist.stats().replaces;
    const mainBeforeSwap = tile.ws.snapshot().mainTabId;
    const secBeforeSwap = tile.ws.snapshot().secondaryTree.tabId;
    const swapOk = await tile.ws.makeMain(secBeforeSwap);
    assert('makeMain ok', swapOk === true);
    const snapSwap = tile.ws.snapshot();
    assertEq('makeMain new main', snapSwap.mainTabId, secBeforeSwap);
    assertEq('makeMain old is secondary', snapSwap.secondaryTree.tabId, mainBeforeSwap);
    assertEq('makeMain focused new main', snapSwap.focusedTabId, secBeforeSwap);
    assertEq('makeMain url is B', tile.hist.getHash(), '#/works/WB');
    assertEq('makeMain no push', tile.hist.stats().pushes, pushesFocus);
    assert('makeMain replaced', tile.hist.stats().replaces > replacesFocus);
    assertEq('makeMain no render', tile.renders.length, rendersFocus);
    assertPersistable('makeMain exact swap persistable', snapSwap);
    assertSecondaryLeavesTileable('makeMain exact swap leaves tileable', snapSwap);

    const hrefAfterSwap = tile.hist.getHash();
    await tile.ws.navigate('#/people/PB', { target: 'current', tabId: snapSwap.secondaryTree.tabId });
    const snapSecNav = tile.ws.snapshot();
    const secTab = snapSecNav.tabs.find(function (t) {
        return t.id === snapSecNav.secondaryTree.tabId;
    });
    const mainTab = snapSecNav.tabs.find(function (t) {
        return t.id === snapSecNav.mainTabId;
    });
    assertEq('secondary nav route', secTab.route, '#/people/PB');
    assertEq('main route unchanged', mainTab.route, '#/works/WB');
    assertEq('secondary nav url isolated', tile.hist.getHash(), hrefAfterSwap);
    assertEq('secondary history length', secTab.history.length, 2);
    assertEq('secondary history index', secTab.historyIndex, 1);

    /* Generic {target:'tile'} navigation never evicts an existing single Secondary leaf (spec):
     * it splits that leaf with the new tab instead. Since B is never unmounted, a denied leave
     * guard on B must not matter at all -- the split succeeds regardless. */
    const splitTile = makeHarness({ hash: '#/works/WA' });
    assertEq('one pane leaves room', splitTile.ws.canAddPane(), true);
    await splitTile.ws.navigate('#/works/WB', { target: 'tile' });
    assertEq('one secondary pane can be split', splitTile.ws.canAddPane(), true);
    const bId = splitTile.ws.snapshot().secondaryTree.tabId;
    const aId = splitTile.ws.snapshot().mainTabId;
    const hrefSplitTile = splitTile.hist.getHash();
    splitTile.setCanLeave(false);
    let splitTab = null;
    const splitTileResult = await splitTile.ws.navigate('#/works/WC', { target: 'tile', onTab: id => { splitTab = id; } });
    assert('split tile succeeds despite denied leave (B never evicted)', !!splitTileResult);
    const snapSplitTile = splitTile.ws.snapshot();
    assertEq('split tile becomes a split node', snapSplitTile.secondaryTree.type, 'split');
    assertEq('split tile keeps B first', snapSplitTile.secondaryTree.first.tabId, bId);
    const cId = snapSplitTile.secondaryTree.second.tabId;
    assertEq('the opener learns the split tab', splitTab, cId);
    assert('split tile new leaf is C, not B', cId !== bId);
    assertEq('split tile main unchanged', snapSplitTile.mainTabId, aId);
    assertEq('split tile focuses new leaf', snapSplitTile.focusedTabId, cId);
    assertEq('split tile url unchanged', splitTile.hist.getHash(), hrefSplitTile);
    assert('split tile B still mounted', splitTile.isMounted(bId));
    assert('split tile C mounted', splitTile.isMounted(cId));

    /* Ambiguous {target:'tile'} navigation (recursive tree, no focused Secondary leaf) must
     * fail exactly as atomically as tileTab(): no new logical tab, no tree mutation, no mount,
     * no paint, no leave check -- just the existing ambiguity announcement and `false`. */
    const ambigNav = makeHarness({ hash: '#/works/WA' });
    await ambigNav.ws.navigate('#/works/WB', { target: 'tile' }); // A Main | B Secondary
    const ambigB = ambigNav.ws.snapshot().secondaryTree.tabId;
    await ambigNav.ws.splitLeaf(ambigB, 'left-right', { hash: '#/works/WC' }); // B | C
    const ambigC = ambigNav.ws.snapshot().secondaryTree.second.tabId;
    const ambigA = ambigNav.ws.snapshot().mainTabId;
    await ambigNav.ws.focusTab(ambigA); // no Secondary leaf focused -> ambiguous
    ambigNav.setCanLeave(false);
    const ambigLeaveBefore = ambigNav.canLeaveCalls();
    const ambigMountBefore = ambigNav.mountedCount();
    const ambigRendersBefore = ambigNav.renders.length;
    const ambigFpBefore = fingerprint(ambigNav);
    const ambigResult = await ambigNav.ws.navigate('#/works/WD', { target: 'tile' });
    assertEq('ambiguous navigateTile declines', ambigResult, false);
    assertEq('an ambiguous tree has no place for a pane', ambigNav.ws.canAddPane(), false);
    assertEq('ambiguous navigateTile fingerprint unchanged', fingerprint(ambigNav), ambigFpBefore);
    assertEq('ambiguous navigateTile no new tab', ambigNav.ws.snapshot().tabs.length, 3);
    assertEq('ambiguous navigateTile no mount', ambigNav.mountedCount(), ambigMountBefore);
    assertEq('ambiguous navigateTile no paint/render', ambigNav.renders.length, ambigRendersBefore);
    assertEq('ambiguous navigateTile no leave check', ambigNav.canLeaveCalls(), ambigLeaveBefore);

    /* Focusing a Secondary leaf resolves the ambiguity: the same call now unambiguously splits
     * that focused leaf (B) with the new tab (D); only D is newly mounted. */
    await ambigNav.ws.focusTab(ambigB);
    assertEq('a focused pane can be split', ambigNav.ws.canAddPane(), true);
    const resolvedResult = await ambigNav.ws.navigate('#/works/WD', { target: 'tile' });
    assert('resolved navigateTile succeeds once a Secondary leaf is focused', !!resolvedResult);
    const snapResolved = ambigNav.ws.snapshot();
    /* B was the target leaf being split, so it's replaced in-place by a new nested split(B, D);
     * the sibling C (never involved) stays exactly where it was, as the outer split's `second`. */
    const innerResolved = snapResolved.secondaryTree.first;
    assertEq('resolved navigateTile nests B under a new split', innerResolved.type, 'split');
    assertEq('resolved navigateTile keeps B first in the nest', innerResolved.first.tabId, ambigB);
    const ambigD = innerResolved.second.tabId;
    assert('resolved navigateTile new leaf is D', ambigD !== ambigB && ambigD !== ambigC && ambigD !== ambigA);
    assertEq('resolved navigateTile C untouched in outer tree', snapResolved.secondaryTree.second.tabId, ambigC);
    assertEq('resolved navigateTile focuses D', snapResolved.focusedTabId, ambigD);
    assertEq('resolved navigateTile only D newly mounted', ambigNav.mountedCount(), ambigMountBefore + 1);
    assert('resolved navigateTile D mounted', ambigNav.isMounted(ambigD));
    assert('resolved navigateTile C untouched', ambigNav.isMounted(ambigC));

    /* Pane-cap {target:'tile'} must be equally atomic: at 1 Main + 3 Secondary, an explicit
     * split-view navigation must not silently fall back to creating a parked tab. Ordinary
     * {target:'new-tab'} is a genuinely different operation and must keep working. */
    const capNav = makeHarness({ hash: '#/works/WA' });
    await capNav.ws.navigate('#/works/WB', { target: 'tile' });
    const capB = capNav.ws.snapshot().secondaryTree.tabId;
    await capNav.ws.splitLeaf(capB, 'top-bottom', { hash: '#/works/WC' });
    const capC = capNav.ws.snapshot().secondaryTree.second.tabId;
    await capNav.ws.splitLeaf(capC, 'left-right', { hash: '#/works/WD' });
    assertEq('cap setup mounted 4', capNav.mountedCount(), 4);
    const capFpBefore = fingerprint(capNav);
    const capMountBefore = capNav.mountedCount();
    const capRendersBefore = capNav.renders.length;
    const capResult = await capNav.ws.navigate('#/works/WE', { target: 'tile' });
    assertEq('pane-cap navigateTile declines', capResult, false);
    assertEq('four panes are all', capNav.ws.canAddPane(), false);
    assertEq('pane-cap navigateTile fingerprint unchanged', fingerprint(capNav), capFpBefore);
    assertEq('pane-cap navigateTile tab count unchanged', capNav.ws.snapshot().tabs.length, 4);
    assertEq('pane-cap navigateTile mounted unchanged', capNav.mountedCount(), capMountBefore);
    assertEq('pane-cap navigateTile no paint/render', capNav.renders.length, capRendersBefore);

    const capNewTabResult = await capNav.ws.navigate('#/works/WE', { target: 'new-tab', activate: false });
    assert('new-tab at cap still succeeds', !!capNewTabResult);
    assertEq('new-tab at cap creates one parked tab', capNav.ws.snapshot().tabs.length, 5);
    assertEq('new-tab at cap does not mount it', capNav.mountedCount(), 4);

    const stack = makeHarness({ hash: '#/works/WA' });
    await stack.ws.navigate('#/works/WB', { target: 'tile' });
    const stackSec = stack.ws.snapshot().secondaryTree.tabId;
    const stackMain = stack.ws.snapshot().mainTabId;
    stack.setCanLeave(false);
    const stackDenied = await stack.ws.setMode('stacked');
    assertEq('stack leave denied', stackDenied, false);
    assertEq('remain tiled', stack.ws.snapshot().mode, 'tiled');
    assertEq('stack denied secondary', stack.ws.snapshot().secondaryTree.tabId, stackSec);
    stack.setCanLeave(true);
    const stackOk = await stack.ws.setMode('stacked');
    assert('stack accepted', stackOk === true);
    const snapStack = stack.ws.snapshot();
    assertEq('stacked mode', snapStack.mode, 'stacked');
    assert('leaf preserved', snapStack.secondaryTree && snapStack.secondaryTree.tabId === stackSec);
    assertEq('stacked focus main', snapStack.focusedTabId, stackMain);
    const restored = await stack.ws.setMode('tiled');
    assert('restore tiled', restored === true);
    assertEq('restored mode', stack.ws.snapshot().mode, 'tiled');
    assertEq('restored secondary', stack.ws.snapshot().secondaryTree.tabId, stackSec);

    const parkedAct = makeHarness({ hash: '#/works/WA' });
    await parkedAct.ws.navigate('#/works/WB', { target: 'tile' });
    await parkedAct.ws.navigate('#/works/WD', { target: 'new-tab', activate: false });
    const snapPark = parkedAct.ws.snapshot();
    const dId = snapPark.tabs[snapPark.tabs.length - 1].id;
    const bStay = snapPark.secondaryTree.tabId;
    const aWas = snapPark.mainTabId;
    await parkedAct.ws.activateTab(dId);
    const snapD = parkedAct.ws.snapshot();
    assertEq('parked activate main D', snapD.mainTabId, dId);
    assertEq('B remains secondary', snapD.secondaryTree.tabId, bStay);
    assert('A not main', snapD.mainTabId !== aWas);
    assertEq('focused D', snapD.focusedTabId, dId);

    const closeSec = makeHarness({ hash: '#/works/WA' });
    await closeSec.ws.navigate('#/works/WB', { target: 'tile' });
    const closeMain = closeSec.ws.snapshot().mainTabId;
    const closeB = closeSec.ws.snapshot().secondaryTree.tabId;
    const closeHref = closeSec.hist.getHash();
    await closeSec.ws.closeTab(closeB);
    const snapCloseSec = closeSec.ws.snapshot();
    assertEq('close secondary stacked', snapCloseSec.mode, 'stacked');
    assertEq('close secondary leaf gone', snapCloseSec.secondaryTree, null);
    assertEq('close secondary main', snapCloseSec.mainTabId, closeMain);
    assertEq('close secondary url', closeSec.hist.getHash(), closeHref);
    assertEq('close secondary focus', snapCloseSec.focusedTabId, closeMain);

    const closeMainWs = makeHarness({ hash: '#/works/WA' });
    await closeMainWs.ws.navigate('#/works/WB', { target: 'tile' });
    const promoteB = closeMainWs.ws.snapshot().secondaryTree.tabId;
    const closeA = closeMainWs.ws.snapshot().mainTabId;
    await closeMainWs.ws.closeTab(closeA);
    const snapCloseMain = closeMainWs.ws.snapshot();
    assertEq('close main promotes B', snapCloseMain.mainTabId, promoteB);
    assertEq('close main no secondary', snapCloseMain.secondaryTree, null);
    assertEq('close main stacked', snapCloseMain.mode, 'stacked');
    assertEq('close main url B', closeMainWs.hist.getHash(), '#/works/WB');
    assertEq('close main focused B', snapCloseMain.focusedTabId, promoteB);
    assertPersistable('close main persistable', snapCloseMain);
    assertSecondaryLeavesTileable('close main leaves tileable', snapCloseMain);

    {
        /* Tile-capable Make Main is not a leave and does not change generation, so it
         * can swap roles while a close confirmation is open. Approval must replan. */
        async function tilePair() {
            const h = makeHarness({ hash: '#/works/WA' });
            await h.ws.navigate('#/works/WB', { target: 'tile' });
            return {
                h: h,
                A: h.ws.snapshot().mainTabId,
                B: h.ws.snapshot().secondaryTree.tabId,
            };
        }

        const promotedControl = await tilePair();
        const promotedLabels = { A: promotedControl.A, B: promotedControl.B };
        await promotedControl.h.ws.makeMain(promotedControl.B);
        const promotedShellAt = promotedControl.h.published.length;
        const promotedClosed = await promotedControl.h.ws.closeTab(promotedControl.B);
        assert('control close of promoted main', promotedClosed === true);
        const promotedExpect = closeOutcome(promotedControl.h, promotedLabels);
        const promotedShell = closeShellSlice(promotedControl.h, promotedLabels, promotedShellAt);

        const promoted = await tilePair();
        const promotedRaceLabels = { A: promoted.A, B: promoted.B };
        let releasePromoted = null;
        promoted.h.setCanLeaveFn(function () {
            return new Promise(function (resolve) { releasePromoted = resolve; });
        });
        let promotedThrew = false;
        const pendingPromoted = promoted.h.ws.closeTab(promoted.B).then(
            function (value) { return value; },
            function () {
                promotedThrew = true;
                return false;
            }
        );
        await Promise.resolve();
        assert('secondary close waits on discard', typeof releasePromoted === 'function');
        const promotedMade = await promoted.h.ws.makeMain(promoted.B);
        assert('make main during secondary close', promotedMade === true);
        assertEq('closed secondary is now main', promoted.h.ws.snapshot().mainTabId, promoted.B);
        assertEq('former main is now secondary', promoted.h.ws.snapshot().secondaryTree.tabId, promoted.A);
        const promotedShellBefore = promoted.h.published.length;
        releasePromoted(true);
        const promotedApproved = await pendingPromoted;
        assert('promoted secondary close does not throw', promotedThrew === false);
        assert('promoted secondary close commits', promotedApproved === true);
        assertEq(
            'promoted secondary close matches final close',
            closeOutcome(promoted.h, promotedRaceLabels),
            promotedExpect
        );
        assertEq(
            'promoted secondary close shell matches',
            closeShellSlice(promoted.h, promotedRaceLabels, promotedShellBefore),
            promotedShell
        );

        const demotedControl = await tilePair();
        const demotedLabels = { A: demotedControl.A, B: demotedControl.B };
        await demotedControl.h.ws.makeMain(demotedControl.B);
        const demotedShellAt = demotedControl.h.published.length;
        const demotedClosed = await demotedControl.h.ws.closeTab(demotedControl.A);
        assert('control close of demoted main', demotedClosed === true);
        const demotedExpect = closeOutcome(demotedControl.h, demotedLabels);
        const demotedShell = closeShellSlice(demotedControl.h, demotedLabels, demotedShellAt);

        const demoted = await tilePair();
        const demotedRaceLabels = { A: demoted.A, B: demoted.B };
        let releaseDemoted = null;
        demoted.h.setCanLeaveFn(function () {
            return new Promise(function (resolve) { releaseDemoted = resolve; });
        });
        let demotedThrew = false;
        const pendingDemoted = demoted.h.ws.closeTab(demoted.A).then(
            function (value) { return value; },
            function () {
                demotedThrew = true;
                return false;
            }
        );
        await Promise.resolve();
        assert('main close waits on discard', typeof releaseDemoted === 'function');
        const demotedMade = await demoted.h.ws.makeMain(demoted.B);
        assert('make main during main close', demotedMade === true);
        assertEq('closed main is now secondary', demoted.h.ws.snapshot().secondaryTree.tabId, demoted.A);
        assertEq('former secondary is now main', demoted.h.ws.snapshot().mainTabId, demoted.B);
        const demotedShellBefore = demoted.h.published.length;
        releaseDemoted(true);
        const demotedApproved = await pendingDemoted;
        assert('demoted main close does not throw', demotedThrew === false);
        assert('demoted main close commits', demotedApproved === true);
        assertEq(
            'demoted main close matches final close',
            closeOutcome(demoted.h, demotedRaceLabels),
            demotedExpect
        );
        assertEq(
            'demoted main close shell matches',
            closeShellSlice(demoted.h, demotedRaceLabels, demotedShellBefore),
            demotedShell
        );
    }

    {
        /* These commits used to park whoever was Main at approval. Make Main can
         * change that role without a leave, so approving A must not park B. */
        async function scene() {
            const h = makeHarness({ hash: '#/works/WA' });
            const parked = await h.ws.openTab('#/works/WP', { activate: false });
            await h.ws.navigate('#/works/WB', { target: 'tile' });
            const snap = h.ws.snapshot();
            return { h: h, A: snap.mainTabId, B: snap.secondaryTree.tabId, P: parked.id };
        }

        function roleView(h) {
            const snap = h.ws.snapshot();
            return JSON.stringify({
                main: snap.mainTabId,
                focus: snap.focusedTabId,
                mode: snap.mode,
                tree: snap.secondaryTree,
                tabs: snap.tabs.map(function (tab) { return tab.id + ':' + tab.route; }),
                url: h.hist.getHash(),
                mounted: snap.tabs.filter(function (tab) { return h.isMounted(tab.id); }).map(function (tab) { return tab.id; }),
                parked: h.life.park.slice(),
                warmParked: h.life.warmPark.slice(),
                destroyed: h.life.destroy.slice(),
            });
        }

        async function raceRole(name, start) {
            const s = await scene();
            const asked = [];
            let release = null;
            s.h.setCanLeaveFn(function (tabId) {
                asked.push(tabId);
                if (asked.length > 1) return false;
                return new Promise(function (resolve) { release = resolve; });
            });
            let threw = false;
            const pending = Promise.resolve(start(s)).then(
                function (value) { return value; },
                function () {
                    threw = true;
                    return false;
                }
            );
            await Promise.resolve();
            assert(name + ' waits on main leave', typeof release === 'function');
            assertEq(name + ' preflighted A', asked[0], s.A);
            const made = await s.h.ws.makeMain(s.B);
            assert(name + ' make main skipped leave', made === true);
            assertEq(name + ' make main did not ask B', asked.indexOf(s.B), -1);
            assert('A stays mounted as secondary', s.h.isMounted(s.A));
            assert('B stays mounted as main', s.h.isMounted(s.B));
            const afterSwap = roleView(s.h);
            release(true);
            const result = await pending;
            assert(name + ' does not throw', threw === false);
            assertEq(name + ' does not apply after the role swap', result, false);
            assertEq(name + ' keeps the post-swap workspace', roleView(s.h), afterSwap);
            assert('B stays mounted', s.h.isMounted(s.B));
            assertEq(name + ' did not park B', s.h.life.park.indexOf(s.B), -1);
            assertEq(name + ' did not warm-park B', s.h.life.warmPark.indexOf(s.B), -1);
            assertEq(name + ' did not destroy B', s.h.life.destroy.indexOf(s.B), -1);
            assertEq(name + ' did not approve B', asked.indexOf(s.B), -1);
        }

        await raceRole('activated new tab', function (s) {
            return s.h.ws.openTab('#/works/WN', { activate: true });
        });
        await raceRole('parked activation', function (s) {
            return s.h.ws.activateTab(s.P);
        });
        await raceRole('parked history', function (s) {
            s.h.hist.setLocation('#/works/WP', {
                prksWorkspace: { v: 1, tabId: s.P, route: '#/works/WP', historyIndex: 0 },
            });
            return s.h.ws.handlePopState(s.h.hist.getState());
        });
    }

    {
        /* A parked id in a batch close can mount while the first prompt is open.
         * Approving that prompt must not destroy it unless the new owner approved.
         * Rejecting the new owner leaves the batch uncommitted. */
        function batchView(h) {
            const snap = h.ws.snapshot();
            return JSON.stringify({
                main: snap.mainTabId,
                focus: snap.focusedTabId,
                mode: snap.mode,
                tree: snap.secondaryTree,
                tabs: snap.tabs.map(function (tab) { return tab.id + ':' + tab.route; }),
                url: h.hist.getHash(),
                mounted: snap.tabs.filter(function (tab) { return h.isMounted(tab.id); }).map(function (tab) { return tab.id; }),
            });
        }

        async function otherScene() {
            const h = makeHarness({ hash: '#/works/WA' });
            await h.ws.navigate('#/works/WM', { target: 'tile' });
            const parked = await h.ws.openTab('#/works/WP', { activate: false });
            const snap = h.ws.snapshot();
            return {
                h: h,
                main: snap.mainTabId,
                mounted: snap.secondaryTree.tabId,
                parked: parked.id,
                keep: snap.mainTabId,
                start: function () { return h.ws.closeOtherTabs(snap.mainTabId); },
            };
        }

        async function rightScene() {
            const h = makeHarness({ hash: '#/works/WA' });
            const anchor = await h.ws.openTab('#/works/WL', { activate: false });
            await h.ws.navigate('#/works/WM', { target: 'tile' });
            const parked = await h.ws.openTab('#/works/WP', { activate: false });
            const snap = h.ws.snapshot();
            return {
                h: h,
                main: snap.mainTabId,
                mounted: snap.secondaryTree.tabId,
                parked: parked.id,
                keep: anchor.id,
                start: function () { return h.ws.closeTabsToTheRight(anchor.id); },
            };
        }

        async function raceBatch(name, scene, approveNew) {
            const s = await scene();
            const gates = Object.create(null);
            const asked = [];
            s.h.setCanLeaveFn(function (tabId) {
                asked.push(tabId);
                if (tabId === s.main) return true;
                return new Promise(function (resolve) { gates[tabId] = resolve; });
            });
            let settled = false;
            let threw = false;
            const pending = Promise.resolve(s.start()).then(
                function (value) {
                    settled = true;
                    return value;
                },
                function () {
                    threw = true;
                    settled = true;
                    return false;
                }
            );
            await Promise.resolve();
            assert(name + ' waits on the mounted tab', typeof gates[s.mounted] === 'function');
            assertEq(name + ' has not asked the parked tab', asked.indexOf(s.parked), -1);
            const activated = await s.h.ws.activateTab(s.parked);
            assert(name + ' activation mounted the parked tab', activated === true);
            assert(name + ' parked tab is mounted', s.h.isMounted(s.parked));
            assert(name + ' original tab still mounted', s.h.isMounted(s.mounted));
            const afterActivate = batchView(s.h);
            const destroyedAfterActivate = s.h.life.destroy.slice();
            gates[s.mounted](true);
            await Promise.resolve();
            await Promise.resolve();
            assert(name + ' close still waiting on the new owner', settled === false);
            assert(name + ' preflights the newly mounted tab', typeof gates[s.parked] === 'function');
            assertEq(name + ' approval does not destroy early', batchView(s.h), afterActivate);
            assertEq(
                name + ' approval destroys nobody yet',
                s.h.life.destroy.join(','),
                destroyedAfterActivate.join(',')
            );
            gates[s.parked](approveNew);
            const result = await pending;
            assert(name + ' does not throw', threw === false);
            if (!approveNew) {
                assertEq(name + ' rejection does not commit', result, false);
                assertEq(name + ' rejection leaves the workspace', batchView(s.h), afterActivate);
                assert(name + ' rejection keeps the new owner mounted', s.h.isMounted(s.parked));
                assert(name + ' rejection keeps the original owner mounted', s.h.isMounted(s.mounted));
                return;
            }
            assert(name + ' commits after the new owner approves', result === true);
            const snap = s.h.ws.snapshot();
            assert('kept tab remains', snap.tabs.some(function (tab) { return tab.id === s.keep; }));
            assert('originally mounted tab is gone', snap.tabs.every(function (tab) { return tab.id !== s.mounted; }));
            assert('newly mounted tab is gone', snap.tabs.every(function (tab) { return tab.id !== s.parked; }));
            assert('newly mounted tab is not still mounted', !s.h.isMounted(s.parked));
        }

        await raceBatch('close other tabs', otherScene, false);
        await raceBatch('close tabs to the right', rightScene, false);
        await raceBatch('close other tabs approved', otherScene, true);
        await raceBatch('close tabs to the right approved', rightScene, true);
    }

    {
        /* Production leave (no injected canLeave) so note flush actually runs.
         * Wave 1 must not flush before the mounted set is stable. A wave 2
         * reject flushes nothing and destroys nothing. A wave 2 approval
         * flushes each still-mounted close id once, including edits made
         * while wave 2 was open, and only then destroys. */
        const prevGetTabContext = globalThis.prksGetTabContext;
        const contexts = Object.create(null);
        try {
            globalThis.prksGetTabContext = function (tabId) {
                if (!contexts[tabId]) {
                    contexts[tabId] = {
                        id: tabId,
                        tabId: tabId,
                        generation: 1,
                        destroyed: false,
                        mounted: false,
                        notes: 1,
                    };
                }
                return contexts[tabId];
            };

            function flushView(h) {
                const snap = h.ws.snapshot();
                return JSON.stringify({
                    main: snap.mainTabId,
                    tabs: snap.tabs.map(function (tab) { return tab.id; }),
                    mounted: snap.tabs.filter(function (tab) { return h.isMounted(tab.id); }).map(function (tab) { return tab.id; }),
                    url: h.hist.getHash(),
                });
            }

            async function productionScene(kind) {
                const h = makeHarness({ hash: '#/works/WA', productionLeave: true });
                if (kind === 'right') {
                    const anchor = await h.ws.openTab('#/works/WL', { activate: false });
                    await h.ws.navigate('#/works/WM', { target: 'tile' });
                    const parked = await h.ws.openTab('#/works/WP', { activate: false });
                    const snap = h.ws.snapshot();
                    return {
                        h: h,
                        main: snap.mainTabId,
                        mounted: snap.secondaryTree.tabId,
                        parked: parked.id,
                        keep: anchor.id,
                        start: function () { return h.ws.closeTabsToTheRight(anchor.id); },
                    };
                }
                await h.ws.navigate('#/works/WM', { target: 'tile' });
                const parked = await h.ws.openTab('#/works/WP', { activate: false });
                const snap = h.ws.snapshot();
                return {
                    h: h,
                    main: snap.mainTabId,
                    mounted: snap.secondaryTree.tabId,
                    parked: parked.id,
                    keep: snap.mainTabId,
                    start: function () { return h.ws.closeOtherTabs(snap.mainTabId); },
                };
            }

            async function untilGate(gates, tabId) {
                for (let i = 0; i < 40; i++) {
                    if (typeof gates[tabId] === 'function') return true;
                    await Promise.resolve();
                }
                return false;
            }

            async function raceFlush(name, kind, approveNew) {
                globalThis.prksTabLeave.registerProbe({
                    id: 'selftest-close-flush',
                    order: 1,
                    assess: function () {
                        return null;
                    },
                });
                globalThis.prksTabLeave.registerFlush(function () {});
                const s = await productionScene(kind);
                if (contexts[s.mounted]) contexts[s.mounted].notes = 1;
                if (contexts[s.parked]) contexts[s.parked].notes = 1;
                const gates = Object.create(null);
                const closeFlushes = [];
                const destroyLenAtFlush = [];
                globalThis.prksTabLeave.registerProbe({
                    id: 'selftest-close-flush',
                    order: 1,
                    assess: function (ctx) {
                        const tabId = ctx && (ctx.tabId || ctx.id);
                        if (tabId === s.main) return true;
                        return new Promise(function (resolve) {
                            gates[tabId] = resolve;
                        });
                    },
                });
                globalThis.prksTabLeave.registerFlush(function (ctx) {
                    if (!ctx || (ctx.tabId !== s.mounted && ctx.tabId !== s.parked)) return;
                    closeFlushes.push({ id: ctx.tabId, notes: ctx.notes });
                    destroyLenAtFlush.push(s.h.life.destroy.length);
                });
                let settled = false;
                let threw = false;
                const pending = Promise.resolve(s.start()).then(
                    function (value) {
                        settled = true;
                        return value;
                    },
                    function () {
                        threw = true;
                        settled = true;
                        return false;
                    }
                );
                assert(name + ' waits on the mounted tab', await untilGate(gates, s.mounted));
                const activated = await s.h.ws.activateTab(s.parked);
                assert(name + ' activation mounted the parked tab', activated === true);
                assert(name + ' parked tab is mounted', s.h.isMounted(s.parked));
                const held = flushView(s.h);
                const destroyBefore = s.h.life.destroy.length;
                gates[s.mounted](true);
                assert(name + ' preflights the newly mounted tab', await untilGate(gates, s.parked));
                assert(name + ' close still waiting on the new owner', settled === false);
                assertEq(name + ' wave 1 did not flush', closeFlushes.length, 0);
                contexts[s.mounted].notes = 4;
                assertEq(name + ' open wave 2 still has not flushed', closeFlushes.length, 0);
                assertEq(name + ' workspace held while wave 2 is open', flushView(s.h), held);
                gates[s.parked](approveNew);
                const result = await pending;
                assert(name + ' does not throw', threw === false);
                if (!approveNew) {
                    assertEq(name + ' rejection does not commit', result, false);
                    assertEq(name + ' rejection flushed nothing', closeFlushes.length, 0);
                    assertEq(name + ' rejection destroyed nothing', s.h.life.destroy.length, destroyBefore);
                    assertEq(name + ' rejection leaves the workspace', flushView(s.h), held);
                    assert(name + ' rejection keeps the new owner mounted', s.h.isMounted(s.parked));
                    assert(name + ' rejection keeps the original owner mounted', s.h.isMounted(s.mounted));
                    return;
                }
                assert(name + ' commits after the new owner approves', result === true);
                assertEq(name + ' flushes the close set once', closeFlushes.length, 2);
                const mountedFlush = closeFlushes.filter(function (row) { return row.id === s.mounted; });
                const parkedFlush = closeFlushes.filter(function (row) { return row.id === s.parked; });
                assertEq(name + ' flushes the original owner once', mountedFlush.length, 1);
                assertEq(name + ' flushes the later edit', mountedFlush[0] && mountedFlush[0].notes, 4);
                assertEq(name + ' flushes the new owner once', parkedFlush.length, 1);
                assert(
                    name + ' flushes before any destroy',
                    destroyLenAtFlush.length === 2 &&
                        destroyLenAtFlush.every(function (len) { return len === destroyBefore; })
                );
                const snap = s.h.ws.snapshot();
                assert('kept tab remains', snap.tabs.some(function (tab) { return tab.id === s.keep; }));
                assert('originally mounted tab is gone', snap.tabs.every(function (tab) { return tab.id !== s.mounted; }));
                assert('newly mounted tab is gone', snap.tabs.every(function (tab) { return tab.id !== s.parked; }));
                assertEq(name + ' destroys both close ids', s.h.life.destroy.length, destroyBefore + 2);
            }

            await raceFlush('flush close other tabs', 'other', false);
            await raceFlush('flush close tabs to the right', 'right', false);
            await raceFlush('flush close other tabs approved', 'other', true);
            await raceFlush('flush close tabs to the right approved', 'right', true);
        } finally {
            if (prevGetTabContext) globalThis.prksGetTabContext = prevGetTabContext;
            else delete globalThis.prksGetTabContext;
            globalThis.prksTabLeave.registerProbe({
                id: 'selftest-close-flush',
                order: 1,
                assess: function () {
                    return null;
                },
            });
            globalThis.prksTabLeave.registerFlush(function () {});
        }
    }

    const unsup = makeHarness({ hash: '#/works/WA' });
    await unsup.ws.navigate('#/people/P1', { target: 'tile' });
    const unsupB = unsup.ws.snapshot().secondaryTree.tabId;
    const unsupA = unsup.ws.snapshot().mainTabId;
    const unsupPushes = unsup.hist.stats().pushes;
    const unsupLeave0 = unsup.canLeaveCalls();
    await unsup.ws.navigate('#/folders', { target: 'current', tabId: unsupB });
    const snapUnsup = unsup.ws.snapshot();
    assertEq('unsupported B is main', snapUnsup.mainTabId, unsupB);
    assertEq('unsupported A is secondary', snapUnsup.secondaryTree && snapUnsup.secondaryTree.tabId, unsupA);
    assertEq('unsupported url folders', unsup.hist.getHash(), '#/folders');
    assert('unsupported pushed', unsup.hist.stats().pushes > unsupPushes);
    assertEq('unsupported one leave', unsup.canLeaveCalls(), unsupLeave0 + 1);
    assertEq('unsupported leave tab B', unsup.lastLeaveTabId(), unsupB);

    const unsupDeny = makeHarness({ hash: '#/works/WA' });
    await unsupDeny.ws.navigate('#/people/P1', { target: 'tile' });
    const denyBefore = fingerprint(unsupDeny);
    const denyLeave0 = unsupDeny.canLeaveCalls();
    const denyB = unsupDeny.ws.snapshot().secondaryTree.tabId;
    unsupDeny.setCanLeave(false);
    const denyResult = await unsupDeny.ws.navigate('#/folders', {
        target: 'current',
        tabId: denyB,
    });
    assertEq('unsupported deny result', denyResult, false);
    assertEq('unsupported deny fingerprint', fingerprint(unsupDeny), denyBefore);
    assertEq('unsupported deny one leave', unsupDeny.canLeaveCalls(), denyLeave0 + 1);
    assertEq('unsupported deny leave B', unsupDeny.lastLeaveTabId(), denyB);

    const foldersZero = makeHarness({ hash: '#/folders' });
    const foldersZeroMain = foldersZero.ws.snapshot().mainTabId;
    await foldersZero.ws.navigate('#/works/WA', { target: 'tile' });
    const workZero = foldersZero.ws.snapshot().secondaryTree.tabId;
    const foldersZeroOk = await foldersZero.ws.makeMain(workZero);
    assert('untileable Make Main zero ok', foldersZeroOk === true);
    const snapZero = foldersZero.ws.snapshot();
    assertEq('untileable zero Main is Work', snapZero.mainTabId, workZero);
    assertEq('untileable zero tree null', snapZero.secondaryTree, null);
    assertEq('untileable zero stacked', snapZero.mode, 'stacked');
    assert('untileable zero Folders remains', snapZero.tabs.some(function (t) { return t.id === foldersZeroMain && t.route === '#/folders'; }));
    assert('untileable zero Folders not destroyed', uniqueTabIds(snapZero) && snapZero.tabs.length === 2);
    assertEq('untileable zero Folders parked', foldersZero.isMounted(foldersZeroMain), false);
    assert('untileable zero Work mounted', foldersZero.isMounted(workZero));
    assertPersistable('untileable zero persistable', snapZero);
    assertSecondaryLeavesTileable('untileable zero leaves tileable', snapZero);

    const foldersSwap = makeHarness({ hash: '#/folders' });
    const foldersId = foldersSwap.ws.snapshot().mainTabId;
    await foldersSwap.ws.navigate('#/works/WA', { target: 'tile' });
    const workAId = foldersSwap.ws.snapshot().secondaryTree.tabId;
    await foldersSwap.ws.splitLeaf(workAId, 'top-bottom', { hash: '#/people/PA' });
    const personId = foldersSwap.ws.snapshot().secondaryTree.second.tabId;
    await foldersSwap.ws.splitLeaf(personId, 'left-right', { hash: '#/concepts/C1' });
    const conceptId = foldersSwap.ws.snapshot().secondaryTree.second.second.tabId;
    const nestedRatio = foldersSwap.ws.snapshot().secondaryTree.ratio;
    const nestedAxis = foldersSwap.ws.snapshot().secondaryTree.axis;
    const foldersRecurseOk = await foldersSwap.ws.makeMain(personId);
    assert('untileable recursive Make Main ok', foldersRecurseOk === true);
    const snapRecurse = foldersSwap.ws.snapshot();
    assertEq('untileable recursive Main is Person', snapRecurse.mainTabId, personId);
    assert('untileable recursive Folders parked', snapRecurse.tabs.some(function (t) { return t.id === foldersId && t.route === '#/folders'; }));
    assert('untileable recursive Folders not in tree', tree.collectLeafTabIds(snapRecurse.secondaryTree).indexOf(foldersId) === -1);
    assert('untileable recursive Person not in tree', tree.collectLeafTabIds(snapRecurse.secondaryTree).indexOf(personId) === -1);
    assertEq('untileable recursive collapsed first', snapRecurse.secondaryTree.first.tabId, workAId);
    assertEq('untileable recursive collapsed second', snapRecurse.secondaryTree.second.tabId, conceptId);
    assertEq('untileable recursive outer axis', snapRecurse.secondaryTree.axis, nestedAxis);
    assertEq('untileable recursive outer ratio', snapRecurse.secondaryTree.ratio, nestedRatio);
    assertEq('untileable recursive still tiled', snapRecurse.mode, 'tiled');
    assert('untileable recursive unique ids', uniqueTabIds(snapRecurse));
    assertPersistable('untileable recursive persistable', snapRecurse);
    assertSecondaryLeavesTileable('untileable recursive leaves tileable', snapRecurse);

    /* ---- Make Main leave guard (old Main cold-park preflight) ---- */
    {
        /* Case 1: Main is untileable (Folder), Secondary is a Work. canLeave(oldMain) => false.
         * Make Main must be a complete, atomic no-op: no promotion, no cold-park, no URL/tree
         * mutation, and the rejected leave must have been checked against the OLD MAIN, not
         * the promoted target. */
        const c1 = makeHarness({ hash: '#/folders' });
        const c1Main = c1.ws.snapshot().mainTabId;
        await c1.ws.navigate('#/works/WA', { target: 'tile' });
        const c1Work = c1.ws.snapshot().secondaryTree.tabId;
        c1.setCanLeave(false);
        const c1Fp = fingerprint(c1);
        const c1MountBefore = c1.mountedCount();
        const c1ParkBefore = c1.life.park.length;
        const c1Result = await c1.ws.makeMain(c1Work);
        assertEq('leave guard case1 rejected', c1Result, false);
        assertEq('leave guard case1 fingerprint unchanged', fingerprint(c1), c1Fp);
        assertEq('leave guard case1 mounted unchanged', c1.mountedCount(), c1MountBefore);
        assertEq('leave guard case1 no cold-park', c1.life.park.length, c1ParkBefore);
        assertEq('leave guard case1 leave checked old Main', c1.lastLeaveTabId(), c1Main);
        assertEq('leave guard case1 leave used old Main own route', c1.lastLeaveHash(), '#/folders');
        assertEq('leave guard case1 main still Folder', c1.ws.snapshot().mainTabId, c1Main);
        assert('leave guard case1 Work still secondary', c1.ws.snapshot().secondaryTree && c1.ws.snapshot().secondaryTree.tabId === c1Work);

        /* Case 2: same setup, canLeave(oldMain) => true. Old Main leave preflight happened,
         * Work becomes Main, Folder cold-parks exactly once, topology matches the existing
         * untileable Make Main expectation (foldersZero above). */
        const c2 = makeHarness({ hash: '#/folders' });
        const c2Main = c2.ws.snapshot().mainTabId;
        await c2.ws.navigate('#/works/WA', { target: 'tile' });
        const c2Work = c2.ws.snapshot().secondaryTree.tabId;
        const c2ParkBefore = c2.life.park.length;
        const c2LeaveBefore = c2.canLeaveCalls();
        const c2Result = await c2.ws.makeMain(c2Work);
        assert('leave guard case2 accepted', c2Result === true);
        assertEq('leave guard case2 leave checked', c2.canLeaveCalls(), c2LeaveBefore + 1);
        assertEq('leave guard case2 leave was old Main', c2.lastLeaveTabId(), c2Main);
        const c2Snap = c2.ws.snapshot();
        assertEq('leave guard case2 main is Work', c2Snap.mainTabId, c2Work);
        assertEq('leave guard case2 tree collapsed', c2Snap.secondaryTree, null);
        assertEq('leave guard case2 stacked', c2Snap.mode, 'stacked');
        assertEq('leave guard case2 Folder cold-parked once', c2.life.park.length, c2ParkBefore + 1);
        assertEq('leave guard case2 Folder cold-parked is old Main', c2.life.park[c2.life.park.length - 1], c2Main);
        assert('leave guard case2 Folder remains open (parked, not destroyed)', c2Snap.tabs.some(function (t) { return t.id === c2Main && t.route === '#/folders'; }));

        /* Case 3: old Main IS tile-capable -- exact role swap. No destructive old-Main leave
         * preflight occurs merely for the role swap (canLeaveCalls unchanged). */
        const c3 = makeHarness({ hash: '#/works/WA' });
        const c3Main = c3.ws.snapshot().mainTabId;
        await c3.ws.navigate('#/works/WB', { target: 'tile' });
        const c3Work = c3.ws.snapshot().secondaryTree.tabId;
        const c3LeaveBefore = c3.canLeaveCalls();
        const c3Result = await c3.ws.makeMain(c3Work);
        assert('leave guard case3 accepted', c3Result === true);
        assertEq('leave guard case3 no leave check', c3.canLeaveCalls(), c3LeaveBefore);
        const c3Snap = c3.ws.snapshot();
        assertEq('leave guard case3 main is Work B', c3Snap.mainTabId, c3Work);
        assertEq('leave guard case3 old main demoted into exact leaf', c3Snap.secondaryTree.tabId, c3Main);
        assertEq('leave guard case3 no cold-park', c3.life.park.length, 0);
    }

    const foldersHide = makeHarness({ hash: '#/folders' });
    const foldersHideMain = foldersHide.ws.snapshot().mainTabId;
    await foldersHide.ws.navigate('#/works/WA', { target: 'tile' });
    const hideWork = foldersHide.ws.snapshot().secondaryTree.tabId;
    await foldersHide.ws.splitLeaf(hideWork, 'left-right', { hash: '#/people/PA' });
    const hidePerson = foldersHide.ws.snapshot().secondaryTree.second.tabId;
    await foldersHide.ws.setMode('stacked');
    foldersHide.hist.setLocation('#/works/WA');
    const hidePopOk = await foldersHide.ws.handlePopState({
        prksWorkspace: { v: 1, tabId: hideWork, route: '#/works/WA', historyIndex: 0 },
    });
    assert('untileable hidden popstate ok', hidePopOk === true);
    const snapHidePop = foldersHide.ws.snapshot();
    assertEq('untileable hidden popstate Main is Work', snapHidePop.mainTabId, hideWork);
    assertEq('untileable hidden popstate stays stacked', snapHidePop.mode, 'stacked');
    assert('untileable hidden popstate Folders parked', snapHidePop.tabs.some(function (t) { return t.id === foldersHideMain && t.route === '#/folders'; }));
    assert('untileable hidden popstate Folders not in tree', tree.collectLeafTabIds(snapHidePop.secondaryTree).indexOf(foldersHideMain) === -1);
    assertEq('untileable hidden popstate remaining leaf', snapHidePop.secondaryTree && snapHidePop.secondaryTree.tabId, hidePerson);
    assertEq('untileable hidden popstate mounts Main only', foldersHide.mountedCount(), 1);
    assertPersistable('untileable hidden popstate persistable', snapHidePop);
    assertSecondaryLeavesTileable('untileable hidden popstate leaves tileable', snapHidePop);
    await foldersHide.ws.setMode('tiled');
    assertEq('untileable hidden popstate show split', foldersHide.ws.snapshot().mode, 'tiled');
    assertEq('untileable hidden popstate show split leaf', foldersHide.ws.snapshot().secondaryTree.tabId, hidePerson);
    assert('untileable hidden popstate show split mounts Person', foldersHide.isMounted(hidePerson));

    const titleSwap = makeHarness({ hash: '#/works/WA' });
    await titleSwap.ws.navigate('#/works/WB', { target: 'tile' });
    const titleB = titleSwap.ws.snapshot().secondaryTree.tabId;
    const titleA = titleSwap.ws.snapshot().mainTabId;
    titleSwap.ws.setResolvedTitleForTab(titleB, '#/works/WB', 'Work B Title');
    titleSwap.ws.setResolvedTitleForTab(titleA, '#/works/WA', 'Work A Title');
    const pub0 = titleSwap.published.length;
    const titleRenders = titleSwap.renders.length;
    await titleSwap.ws.makeMain(titleB);
    assert('makeMain published title', titleSwap.published.length > pub0);
    assertEq(
        'makeMain shell title',
        titleSwap.published[titleSwap.published.length - 1].title,
        'Work B Title'
    );
    assertEq('makeMain shell tab', titleSwap.published[titleSwap.published.length - 1].tabId, titleB);
    assertEq('makeMain still no render', titleSwap.renders.length, titleRenders);

    const titleClose = makeHarness({ hash: '#/works/WA' });
    await titleClose.ws.navigate('#/works/WB', { target: 'tile' });
    const closeTitleB = titleClose.ws.snapshot().secondaryTree.tabId;
    const closeTitleA = titleClose.ws.snapshot().mainTabId;
    titleClose.ws.setResolvedTitleForTab(closeTitleB, '#/works/WB', 'Promoted Work B');
    await titleClose.ws.closeTab(closeTitleA);
    assertEq('close main shell title', titleClose.published[titleClose.published.length - 1].title, 'Promoted Work B');
    assertEq('close main shell tab', titleClose.published[titleClose.published.length - 1].tabId, closeTitleB);

    const popTile = makeHarness({ hash: '#/works/WA' });
    await popTile.ws.navigate('#/works/WB', { target: 'tile' });
    const popA = popTile.ws.snapshot().mainTabId;
    const popB = popTile.ws.snapshot().secondaryTree.tabId;
    popTile.hist.pushState(popTile.hist.getState(), popTile.hist.getHref());
    await popTile.ws.makeMain(popB);
    assertEq('pop prep B main', popTile.ws.snapshot().mainTabId, popB);
    const parkBeforeBack = popTile.life.park.length;
    const destroyBeforeBack = popTile.life.destroy.length;
    const mountBeforeBack = popTile.life.mount.length;
    const leaveBeforeBack = popTile.canLeaveCalls();
    const rendersBeforeBack = popTile.renders.length;
    assert('hist back exists', popTile.hist.back() === true);
    const backOk = await popTile.ws.handlePopState(popTile.hist.getState());
    assert('tiled back ok', backOk === true);
    const snapBack = popTile.ws.snapshot();
    assertEq('back A main', snapBack.mainTabId, popA);
    assertEq('back B secondary', snapBack.secondaryTree && snapBack.secondaryTree.tabId, popB);
    assertEq('back url A', popTile.hist.getHash(), '#/works/WA');
    assertEq('back mounted 2', popTile.mountedCount(), 2);
    assert('back A mounted', popTile.isMounted(popA));
    assert('back B mounted', popTile.isMounted(popB));
    assertEq('back no park', popTile.life.park.length, parkBeforeBack);
    assertEq('back no destroy', popTile.life.destroy.length, destroyBeforeBack);
    assertEq('back no remount', popTile.life.mount.length, mountBeforeBack);
    assertEq('back no leave', popTile.canLeaveCalls(), leaveBeforeBack);
    assertEq('back no render', popTile.renders.length, rendersBeforeBack);
    assert('hist forward exists', popTile.hist.forward() === true);
    const fwdOk = await popTile.ws.handlePopState(popTile.hist.getState());
    assert('tiled forward ok', fwdOk === true);
    const snapFwd = popTile.ws.snapshot();
    assertEq('fwd B main', snapFwd.mainTabId, popB);
    assertEq('fwd A secondary', snapFwd.secondaryTree && snapFwd.secondaryTree.tabId, popA);
    assertEq('fwd url B', popTile.hist.getHash(), '#/works/WB');
    assertEq('fwd mounted 2', popTile.mountedCount(), 2);
    assertEq('fwd no park', popTile.life.park.length, parkBeforeBack);
    assertEq('fwd no destroy', popTile.life.destroy.length, destroyBeforeBack);
    assertEq('fwd no remount', popTile.life.mount.length, mountBeforeBack);

    const hiddenPop = makeHarness({ hash: '#/works/WA' });
    await hiddenPop.ws.navigate('#/works/WB', { target: 'tile' });
    const hiddenA = hiddenPop.ws.snapshot().mainTabId;
    const hiddenB = hiddenPop.ws.snapshot().secondaryTree.tabId;
    await hiddenPop.ws.splitLeaf(hiddenB, 'top-bottom', { hash: '#/works/WC' });
    const hiddenC = hiddenPop.ws.snapshot().secondaryTree.second.tabId;
    await hiddenPop.ws.splitLeaf(hiddenC, 'left-right', { hash: '#/works/WD' });
    const hiddenD = hiddenPop.ws.snapshot().secondaryTree.second.second.tabId;
    const originalHiddenTree = jsonClone(hiddenPop.ws.snapshot().secondaryTree);
    hiddenPop.hist.pushState(hiddenPop.hist.getState(), hiddenPop.hist.getHref());
    await hiddenPop.ws.makeMain(hiddenD);
    await hiddenPop.ws.setMode('stacked');
    assertEq('hidden pop prep only main mounted', hiddenPop.mountedCount(), 1);
    assert('hidden pop history back exists', hiddenPop.hist.back() === true);
    const hiddenBackOk = await hiddenPop.ws.handlePopState(hiddenPop.hist.getState());
    assert('hidden deep pop accepted', hiddenBackOk === true);
    const hiddenBack = hiddenPop.ws.snapshot();
    assertEq('hidden deep pop restores A main', hiddenBack.mainTabId, hiddenA);
    assertEq('hidden deep pop keeps mode stacked', hiddenBack.mode, 'stacked');
    assertEq('hidden deep pop swaps D into exact A leaf', JSON.stringify(hiddenBack.secondaryTree), JSON.stringify(originalHiddenTree));
    assertEq('hidden deep pop keeps B', hiddenBack.secondaryTree.first.tabId, hiddenB);
    assertEq('hidden deep pop keeps C', hiddenBack.secondaryTree.second.first.tabId, hiddenC);
    assertEq('hidden deep pop keeps D', hiddenBack.secondaryTree.second.second.tabId, hiddenD);
    assertEq('hidden deep pop mounts only A', hiddenPop.mountedCount(), 1);
    assertPersistable('hidden deep pop persistable', hiddenBack);
    assertSecondaryLeavesTileable('hidden deep pop leaves tileable', hiddenBack);

    const popDenyA = makeHarness({ hash: '#/works/WA' });
    await popDenyA.ws.navigate('#/people/PA');
    await popDenyA.ws.navigate('#/works/WB', { target: 'tile' });
    const denyPopB = popDenyA.ws.snapshot().secondaryTree.tabId;
    const denyPopA = popDenyA.ws.snapshot().mainTabId;
    await popDenyA.ws.makeMain(denyPopB);
    popDenyA.setCanLeave(false);
    const denyFp = fingerprint(popDenyA);
    assert('deny hist back', popDenyA.hist.back() === true);
    const denyPop = await popDenyA.ws.handlePopState(popDenyA.hist.getState());
    assertEq('pop route-change deny', denyPop, false);
    const denySnap = popDenyA.ws.snapshot();
    assertEq('pop deny still B main', denySnap.mainTabId, denyPopB);
    assertEq('pop deny A still secondary', denySnap.secondaryTree && denySnap.secondaryTree.tabId, denyPopA);
    assertEq('pop deny url restored', popDenyA.hist.getHash(), '#/works/WB');
    void denyFp;
    assertEq('pop deny leave A', popDenyA.lastLeaveTabId(), denyPopA);

    /* ---- Popstate promotion: visible-Secondary target + untileable old Main ---- */
    {
        /* Reject old Main's leave: popstate canceled, state/tree/URL unchanged. The target's
         * own route is not changing here, so only the old-Main cold-park preflight is in play. */
        const pp1 = makeHarness({ hash: '#/folders' });
        const pp1Main = pp1.ws.snapshot().mainTabId;
        await pp1.ws.navigate('#/works/WA', { target: 'tile' });
        const pp1Work = pp1.ws.snapshot().secondaryTree.tabId;
        pp1.setCanLeave(false);
        /* restoreMainUrl() legitimately re-asserts the current URL via replaceState on
         * rejection, so compare workspace state (not the full fingerprint, which also counts
         * history replaces) to confirm nothing else moved. */
        const pp1SnapBefore = JSON.stringify(pp1.ws.snapshot());
        const popState1 = { prksWorkspace: { v: 1, tabId: pp1Work, route: '#/works/WA', historyIndex: 0 } };
        const pp1Result = await pp1.ws.handlePopState(popState1);
        assertEq('popstate promotion reject result', pp1Result, false);
        assertEq('popstate promotion reject state unchanged', JSON.stringify(pp1.ws.snapshot()), pp1SnapBefore);
        assertEq('popstate promotion reject leave checked old Main', pp1.lastLeaveTabId(), pp1Main);
        assertEq('popstate promotion reject leave used old Main own route', pp1.lastLeaveHash(), '#/folders');
        assertEq('popstate promotion reject main unchanged', pp1.ws.snapshot().mainTabId, pp1Main);

        /* Approve: promotion succeeds, Folder cold-parks, Work becomes Main. */
        const pp2 = makeHarness({ hash: '#/folders' });
        const pp2Main = pp2.ws.snapshot().mainTabId;
        await pp2.ws.navigate('#/works/WA', { target: 'tile' });
        const pp2Work = pp2.ws.snapshot().secondaryTree.tabId;
        const popState2 = { prksWorkspace: { v: 1, tabId: pp2Work, route: '#/works/WA', historyIndex: 0 } };
        const pp2Result = await pp2.ws.handlePopState(popState2);
        assert('popstate promotion approve result', pp2Result === true);
        const pp2Snap = pp2.ws.snapshot();
        assertEq('popstate promotion approve main is Work', pp2Snap.mainTabId, pp2Work);
        assertEq('popstate promotion approve tree collapsed', pp2Snap.secondaryTree, null);
        assert('popstate promotion approve Folder parked', pp2.life.park.indexOf(pp2Main) !== -1);

        /* Both required preflights (target route-change AND old-Main cold-park) must complete
         * before ANY mutation. Reject the SECOND preflight (old Main) after the FIRST (target's
         * own route change) already succeeded, and assert nothing was mutated at all: not the
         * target's route/history, not the tree, not Main. */
        const pp3 = makeHarness({ hash: '#/folders' });
        const pp3Main = pp3.ws.snapshot().mainTabId;
        await pp3.ws.navigate('#/works/WA', { target: 'tile' });
        const pp3Work = pp3.ws.snapshot().secondaryTree.tabId;
        /* Give the Secondary leaf a second history entry so a popstate targeting index 0
         * actually changes its route (back navigation within that tab's own history). */
        await pp3.ws.navigate('#/works/WA2', { target: 'current', tabId: pp3Work });
        pp3.setCanLeaveFn(function (tabId) {
            /* The target's own route-change preflight succeeds; the old Main's cold-park
             * preflight is rejected. */
            return tabId !== pp3Main;
        });
        const pp3SnapBefore = JSON.stringify(pp3.ws.snapshot());
        const pp3LogBefore = pp3.leaveCallLog().length;
        const popState3 = { prksWorkspace: { v: 1, tabId: pp3Work, route: '#/works/WA', historyIndex: 0 } };
        const pp3Result = await pp3.ws.handlePopState(popState3);
        assertEq('popstate promotion combined reject result', pp3Result, false);
        assertEq('popstate promotion combined reject state unchanged', JSON.stringify(pp3.ws.snapshot()), pp3SnapBefore);
        const pp3Log = pp3.leaveCallLog().slice(pp3LogBefore);
        assert('popstate promotion combined reject checked target first', pp3Log.length >= 1 && pp3Log[0].tabId === pp3Work);
        assert('popstate promotion combined reject checked old Main second', pp3Log.length >= 2 && pp3Log[1].tabId === pp3Main);
        assertEq('popstate promotion combined reject target route unchanged', pp3.ws.snapshot().tabs.find(function (t) { return t.id === pp3Work; }).route, '#/works/WA2');
        assertEq('popstate promotion combined reject main unchanged', pp3.ws.snapshot().mainTabId, pp3Main);
    }

    const n0 = makeHarness({ hash: '#/works/WA' });
    await n0.ws.setNarrowFallback(true);
    n0.ws.bootstrap('#/works/WA');
    assertEq('initial narrow mode', n0.ws.snapshot().mode, 'stacked');
    assertEq('initial narrow visual', n0.ws.visualTiled(), false);
    assertEq('initial narrow mounted', n0.mountedCount(), 1);

    const nRestore = globalThis.prksWorkspaceRestoreFocus;
    const nRestored = [];
    globalThis.prksWorkspaceRestoreFocus = tabId => { nRestored.push(tabId); };
    const nTile = makeHarness({ hash: '#/works/WA' });
    await nTile.ws.setNarrowFallback(true);
    const nMain = nTile.ws.snapshot().mainTabId;
    const nRenders0 = nTile.renders.length;
    let nOpened = null;
    await nTile.ws.navigate('#/works/WB', { target: 'tile', title: 'Book B', onTab: id => { nOpened = id; } });
    const nSnap = nTile.ws.snapshot();
    assertEq('narrow tile returns the keyboard focus to Main', nRestored.at(-1), nMain);
    if (nRestore) globalThis.prksWorkspaceRestoreFocus = nRestore;
    else delete globalThis.prksWorkspaceRestoreFocus;
    assertEq('narrow tile keeps the single-pane layout', nSnap.mode, 'stacked');
    assertEq('a narrow window has no place for a pane', nTile.ws.canAddPane(), false);
    assertEq('narrow tile adds no leaf', nSnap.secondaryTree, null);
    const nB = nSnap.tabs[1].id;
    assertEq('the opener learns the parked tab', nOpened, nB);
    assertEq('narrow tile parks B under its own title', nSnap.tabs[1].title, 'Book B');
    assertEq('narrow tile visual', nTile.ws.visualTiled(), false);
    assertEq('narrow tile focus main', nSnap.focusedTabId, nMain);
    assertEq('narrow tile mounted 1', nTile.mountedCount(), 1);
    assertEq('narrow tile no render B', nTile.renders.length, nRenders0);
    assert('narrow B not mounted', !nTile.isMounted(nB));
    assertEq('narrow tile announce count', nTile.announcements.length, 1);
    assertEq('narrow tile announce kind', nTile.announcements[0].kind, 'narrow');
    const nAnnounceBeforeWiden = nTile.announcements.length;
    await nTile.ws.setNarrowFallback(false);
    assertEq('widen does not re-announce', nTile.announcements.length, nAnnounceBeforeWiden);
    assertEq('widen brings no refused split back', nTile.ws.visualTiled(), false);
    await nTile.ws.tileTab(nB);
    assertEq('the parked tab splits once there is room', nTile.ws.visualTiled(), true);
    assert('widen B mounted', nTile.isMounted(nB));

    const nHidden = makeHarness({ hash: '#/works/WA' });
    await nHidden.ws.navigate('#/works/WB', { target: 'tile' });
    await nHidden.ws.setMode('stacked');
    await nHidden.ws.setNarrowFallback(true);
    const nHiddenAnnounced = nHidden.announcements.length;
    assertEq('narrow Show split is refused', await nHidden.ws.setMode('tiled'), false);
    assertEq('narrow Show split keeps the split hidden', nHidden.ws.snapshot().mode, 'stacked');
    assertEq('narrow Show split announces', nHidden.announcements.slice(nHiddenAnnounced).map(a => a.kind).join(), 'narrow');

    const nParked = makeHarness({ hash: '#/works/WA' });
    await nParked.ws.navigate('#/works/WZ', { target: 'new-tab', activate: false });
    const nZ = nParked.ws.snapshot().tabs[1].id;
    await nParked.ws.setNarrowFallback(true);
    const nParkedBeforeTile = nParked.announcements.length;
    await nParked.ws.tileTab(nZ);
    assertEq('narrow tileTab mode', nParked.ws.snapshot().mode, 'stacked');
    assertEq('narrow tileTab secondary', nParked.ws.snapshot().secondaryTree, null);
    assertEq('narrow tileTab visual', nParked.ws.visualTiled(), false);
    assertEq('narrow tileTab mounted', nParked.mountedCount(), 1);
    assertEq('narrow tileTab focus main', nParked.ws.snapshot().focusedTabId, nParked.ws.snapshot().mainTabId);
    assertEq('narrow tileTab announce once', nParked.announcements.length, nParkedBeforeTile + 1);
    assertEq('narrow tileTab announce kind', nParked.announcements[nParkedBeforeTile].kind, 'narrow');

    const nFocus = makeHarness({ hash: '#/concepts/C1' });
    const prevRestoreFocus = globalThis.prksWorkspaceRestoreFocus;
    const restoredFocus = [];
    globalThis.prksWorkspaceRestoreFocus = function (tabId) { restoredFocus.push(tabId); };
    try {
        await nFocus.ws.setNarrowFallback(true);
        assertEq('narrow fallback with no split keeps focus', restoredFocus.length, 0);
        await nFocus.ws.setNarrowFallback(false);
        assertEq('widen with no split keeps focus', restoredFocus.length, 0);
    } finally {
        if (prevRestoreFocus) globalThis.prksWorkspaceRestoreFocus = prevRestoreFocus;
        else delete globalThis.prksWorkspaceRestoreFocus;
    }

    /* Passive-fallback layout reconciliation must stay silent: only an explicit split/Show-split
     * attempt announces (and shows visible status in the production announce path). */
    const nQuiet = makeHarness({ hash: '#/works/WA' });
    await nQuiet.ws.navigate('#/works/WB', { target: 'tile' });
    assert('wide tile announced split', nQuiet.announcements.some(function (a) { return a.kind === 'split' || a.kind === 'tile'; }));
    const quietBefore = nQuiet.announcements.length;
    await nQuiet.ws.setNarrowFallback(true);
    assertEq('setNarrowFallback does not announce', nQuiet.announcements.length, quietBefore);
    await nQuiet.ws.setNarrowFallback(true);
    assertEq('repeat setNarrowFallback still quiet', nQuiet.announcements.length, quietBefore);
    await nQuiet.ws.tileTab(nQuiet.ws.snapshot().secondaryTree.tabId);
    assertEq('re-tile under narrow announces once', nQuiet.announcements.length, quietBefore + 1);
    assertEq('re-tile under narrow kind', nQuiet.announcements[quietBefore].kind, 'narrow');
    await nQuiet.ws.tileTab(nQuiet.ws.snapshot().secondaryTree.tabId);
    assertEq('second explicit re-tile announces again', nQuiet.announcements.length, quietBefore + 2);

    const nLeave = makeHarness({ hash: '#/works/WA' });
    await nLeave.ws.navigate('#/works/WB', { target: 'tile' });
    const nLeaveB = nLeave.ws.snapshot().secondaryTree.tabId;
    const nLeaveA = nLeave.ws.snapshot().mainTabId;
    const nLeaveFp = fingerprint(nLeave);
    const nLeaveMount = nLeave.mountedCount();
    nLeave.setCanLeave(false);
    const nDenied = await nLeave.ws.setNarrowFallback(true);
    assertEq('narrow leave denied', nDenied, false);
    assertEq('narrow deny fingerprint', fingerprint(nLeave), nLeaveFp);
    assertEq('narrow deny visual tiled', nLeave.ws.visualTiled(), true);
    assertEq('narrow deny mounted', nLeave.mountedCount(), nLeaveMount);
    assert('narrow deny B mounted', nLeave.isMounted(nLeaveB));
    nLeave.setCanLeave(true);
    const nAccepted = await nLeave.ws.setNarrowFallback(true);
    assert('narrow leave accepted', nAccepted === true);
    assertEq('narrow accept mode still tiled', nLeave.ws.snapshot().mode, 'tiled');
    assert('narrow accept leaf kept', nLeave.ws.snapshot().secondaryTree && nLeave.ws.snapshot().secondaryTree.tabId === nLeaveB);
    assertEq('narrow accept visual', nLeave.ws.visualTiled(), false);
    assertEq('narrow accept mounted 1', nLeave.mountedCount(), 1);
    assert('narrow accept A mounted', nLeave.isMounted(nLeaveA));
    assert('narrow accept B parked', !nLeave.isMounted(nLeaveB));

    const tileTabH = makeHarness({ hash: '#/works/WA' });
    await tileTabH.ws.navigate('#/works/WZ', { target: 'new-tab', activate: false });
    const parkedZ = tileTabH.ws.snapshot().tabs[1].id;
    const zHist = tileTabH.ws.snapshot().tabs[1].history.slice();
    await tileTabH.ws.tileTab(parkedZ);
    assertEq('tileTab mode', tileTabH.ws.snapshot().mode, 'tiled');
    assertEq('tileTab secondary', tileTabH.ws.snapshot().secondaryTree.tabId, parkedZ);
    assertEq('tileTab no duplicate', tileTabH.ws.snapshot().tabs.length, 2);
    const zAfter = tileTabH.ws.snapshot().tabs.find(function (t) { return t.id === parkedZ; });
    assert('tileTab same history', JSON.stringify(zAfter.history) === JSON.stringify(zHist));
    const foundZ = tileTabH.ws.findTabByRoute('#/works/WZ', { excludeMain: true, excludeVisibleSecondary: true });
    assertEq('findTabByRoute skips visible secondary', foundZ, null);
    await tileTabH.ws.setMode('stacked');
    const foundParked = tileTabH.ws.findTabByRoute('#/works/WZ', { excludeMain: true, excludeVisibleSecondary: true });
    assert('findTabByRoute parked', !!(foundParked && foundParked.id === parkedZ));
    assertEq('findTabByRoute skips main', tileTabH.ws.findTabByRoute('#/works/WA', { excludeMain: true }) === null, true);

    const closeBatch = makeHarness({ hash: '#/works/WA' });
    await closeBatch.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    await closeBatch.ws.navigate('#/works/WC', { target: 'new-tab', activate: false });
    await closeBatch.ws.navigate('#/works/WD', { target: 'new-tab', activate: false });
    const batchIds = closeBatch.ws.snapshot().tabs.map(function (t) { return t.id; });
    await closeBatch.ws.closeTabsToTheRight(batchIds[1]);
    const afterRight = closeBatch.ws.snapshot();
    assertEq('close to right count', afterRight.tabs.length, 2);
    assertEq('close to right keep 0', afterRight.tabs[0].id, batchIds[0]);
    assertEq('close to right keep 1', afterRight.tabs[1].id, batchIds[1]);
    assertEq('close to right main', afterRight.mainTabId, batchIds[0]);

    const othersH = makeHarness({ hash: '#/works/WA' });
    await othersH.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    await othersH.ws.navigate('#/works/WC', { target: 'new-tab', activate: true });
    const othersIds = othersH.ws.snapshot().tabs.map(function (t) { return t.id; });
    const othersRenders = othersH.renders.length;
    await othersH.ws.closeOtherTabs(othersIds[2]);
    const afterOthers = othersH.ws.snapshot();
    assertEq('close others count', afterOthers.tabs.length, 1);
    assertEq('close others keep', afterOthers.mainTabId, othersIds[2]);
    assertEq('close others no extra render', othersH.renders.length, othersRenders);

    const othersParked = makeHarness({ hash: '#/works/WA' });
    await othersParked.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    const parkedKeep = othersParked.ws.snapshot().tabs[1].id;
    const parkedRenders = othersParked.renders.length;
    await othersParked.ws.closeOtherTabs(parkedKeep);
    const afterParkedKeep = othersParked.ws.snapshot();
    assertEq('close others parked keep count', afterParkedKeep.tabs.length, 1);
    assertEq('close others parked is main', afterParkedKeep.mainTabId, parkedKeep);
    assert('close others parked rendered', othersParked.renders.length > parkedRenders);

    const othersLeave = makeHarness({ hash: '#/works/WA' });
    await othersLeave.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    await othersLeave.ws.tileTab(othersLeave.ws.snapshot().tabs[1].id);
    othersLeave.setCanLeave(false);
    const othersLeaveFp = fingerprint(othersLeave);
    const othersDenied = await othersLeave.ws.closeOtherTabs(othersLeave.ws.snapshot().mainTabId);
    assertEq('close others leave denied', othersDenied, false);
    assertEq('close others leave fingerprint', fingerprint(othersLeave), othersLeaveFp);

    {
        const undos = [];
        const reopenH = makeHarness({ hash: '#/works/WA', onTabsClosed: (count, undo) => undos.push({ count, undo }) });
        const panes = () => { const s = reopenH.ws.snapshot(); return JSON.stringify([s.mode, s.mainTabId, s.secondaryTree]); };
        const tabs = () => reopenH.ws.snapshot().tabs.map(t => t.id);
        for (const id of ['WB', 'WC', 'WD']) {
            await reopenH.ws.navigate('#/works/' + id, { target: 'new-tab', activate: false });
        }
        const [a, b, c] = tabs();
        const all = tabs();
        assertEq('nothing to reopen at first', reopenH.ws.canReopenTab(), false);
        assertEq('reopen without a closed tab does nothing', await reopenH.ws.reopenClosed(), false);

        await reopenH.ws.navigate('#/works/WA2', { tabId: a });
        await reopenH.ws.closeTab(a);
        assertEq('a single close offers no undo', undos.length, 0);
        await reopenH.ws.reopenClosed();
        const mainAgain = reopenH.ws.snapshot().tabs[0];
        assertEq('a reopened tab is at its old place', tabs().join(), all.join());
        assertEq('a reopened tab is main', reopenH.ws.snapshot().mainTabId, a);
        assertEq('a reopened tab keeps its history', mainAgain.history.join(), '#/works/WA,#/works/WA2');

        await reopenH.ws.tileTab(b);
        const tiled = panes();
        await reopenH.ws.closeOtherTabs(a);
        assertEq('a batch close tells its count', undos[0].count, 3);
        await reopenH.ws.navigate('#/works/WE', { target: 'new-tab', activate: false });
        await reopenH.ws.closeTab(tabs()[1]);
        await undos[0].undo();
        assertEq('undo brings back its own close, not a later one', tabs().join(), all.join());
        assertEq('undo brings back the panes', panes(), tiled);
        await undos[0].undo();
        assertEq('undo works once', tabs().join(), all.join());

        await reopenH.ws.closeTab(b);
        await reopenH.ws.closeTab(c);
        await reopenH.ws.reopenClosed();
        assert('the last closed tab comes back first', tabs().includes(c) && !tabs().includes(b));

        await reopenH.ws.reopenClosed();
        await reopenH.ws.closeOtherTabs(c);
        for (let i = 0; i < 3; i++) await reopenH.ws.reopenClosed();
        assertEq('one by one the tabs of a batch come back in their order', tabs().join(), all.join());

        await reopenH.ws.activateTab(a);
        await reopenH.ws.tileTab(b);
        await reopenH.ws.setMode('stacked');
        await reopenH.ws.closeTab(b);
        await reopenH.ws.reopenClosed();
        assertEq('a tab of a hidden split comes back in view', reopenH.ws.snapshot().mainTabId, b);

        const count = tabs().length;
        reopenH.setCanLeave(false);
        await reopenH.ws.closeTab(reopenH.ws.snapshot().mainTabId);
        reopenH.setCanLeave(true);
        assertEq('a refused close keeps the tab', tabs().length, count);
        await reopenH.ws.reopenClosed();
        assertEq('a refused close leaves nothing to reopen', new Set(tabs()).size, count + 1);
    }

    const box = { ws: null, modes: [] };
    const replaceH = makeHarness({
        hash: '#/works/WA',
        onChange: function () {
            if (box.ws) box.modes.push(box.ws.snapshot().mode);
        },
    });
    box.ws = replaceH.ws;
    await replaceH.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
    await replaceH.ws.tileTab(replaceH.ws.snapshot().tabs[1].id);
    await replaceH.ws.navigate('#/works/WC', { target: 'new-tab', activate: false });
    const replaceB = replaceH.ws.snapshot().secondaryTree.tabId;
    const replaceC = replaceH.ws.snapshot().tabs[2].id;
    const replaceA = replaceH.ws.snapshot().mainTabId;
    const replaceMountA = replaceH.isMounted(replaceA);
    box.modes.length = 0;
    /* tileTab() on a parked tab, with exactly one existing Secondary leaf, splits that leaf
     * instead of replacing it (spec: no "Replace split pane" command exists). */
    await replaceH.ws.tileTab(replaceC);
    const snapAfterSplit = replaceH.ws.snapshot();
    assertEq('tileTab splits instead of replacing', snapAfterSplit.secondaryTree.type, 'split');
    assertEq('tileTab split keeps B first', snapAfterSplit.secondaryTree.first.tabId, replaceB);
    assertEq('tileTab split adds C second', snapAfterSplit.secondaryTree.second.tabId, replaceC);
    assertEq('tileTab split main stable', snapAfterSplit.mainTabId, replaceA);
    assertEq('tileTab split focuses C', snapAfterSplit.focusedTabId, replaceC);
    assert('tileTab split no stacked paint', box.modes.every(function (m) { return m === 'tiled'; }));
    assert('tileTab split A still mounted', replaceH.isMounted(replaceA) === replaceMountA);
    assert('tileTab split B still mounted (never evicted)', replaceH.isMounted(replaceB));

    /* With a recursive tree and no focused Secondary leaf, generic tileTab declines rather than
     * guessing a placement -- and never even consults the leave guard, since nothing would be
     * evicted either way. */
    replaceH.setCanLeave(false);
    await replaceH.ws.navigate('#/works/WD', { target: 'new-tab', activate: false });
    const replaceD = replaceH.ws.snapshot().tabs[replaceH.ws.snapshot().tabs.length - 1].id;
    await replaceH.ws.focusTab(replaceA);
    const ambiguousLeaveCalls = replaceH.canLeaveCalls();
    const ambiguousFp = fingerprint(replaceH);
    box.modes.length = 0;
    const ambiguousResult = await replaceH.ws.tileTab(replaceD);
    assertEq('tileTab declines when ambiguous (no focused Secondary leaf)', ambiguousResult, false);
    assertEq('tileTab ambiguous fingerprint unchanged', fingerprint(replaceH), ambiguousFp);
    assertEq('tileTab ambiguous no paint', box.modes.length, 0);
    assertEq('tileTab ambiguous did not consult leave guard', replaceH.canLeaveCalls(), ambiguousLeaveCalls);
    }

    /* =================== Recursive Secondary splits =================== */

    {
        /* Split right/down build a recursive tree; only the new leaf mounts. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const A = h.ws.snapshot().mainTabId;
        const B = h.ws.snapshot().secondaryTree.tabId;
        assertEq('single leaf mounted 2', h.mountedCount(), 2);

        const okC = await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        assert('split down B with C ok', !!okC);
        let snap = h.ws.snapshot();
        assertEq('split down tree is split', snap.secondaryTree.type, 'split');
        assertEq('split down axis', snap.secondaryTree.axis, 'top-bottom');
        assertEq('split down ratio default', snap.secondaryTree.ratio, 0.5);
        assertEq('split down first is B', snap.secondaryTree.first.tabId, B);
        const C = snap.secondaryTree.second.tabId;
        assert('split down second is new leaf', C !== B && C !== A);
        assertEq('split down mounted 3', h.mountedCount(), 3);
        assert('split down A still mounted (unaffected)', h.isMounted(A));
        assert('split down B still mounted (unaffected)', h.isMounted(B));
        assertEq('split down focuses new leaf', snap.focusedTabId, C);
        assertEq('main unchanged after split', snap.mainTabId, A);

        const okD = await h.ws.splitLeaf(C, 'left-right', { hash: '#/works/WD' });
        assert('split right C with D ok', !!okD);
        snap = h.ws.snapshot();
        const nested = snap.secondaryTree.second;
        assertEq('nested split axis', nested.axis, 'left-right');
        assertEq('nested split first is C', nested.first.tabId, C);
        const D = nested.second.tabId;
        assert('nested split second is new leaf D', D !== A && D !== B && D !== C);
        assertEq('4 leaves total mounted (1 main + 3 secondary)', h.mountedCount(), 4);
        assertEq('deterministic leaf order B,C,D', [snap.secondaryTree.first.tabId, nested.first.tabId, nested.second.tabId].join(','), [B, C, D].join(','));
        assertEq('D focused after split', snap.focusedTabId, D);

        /* Visible-pane cap: 1 Main + 3 Secondary already mounted -> further splits refused. */
        const capBefore = fingerprint(h);
        const capResult = await h.ws.splitLeaf(D, 'left-right', { hash: '#/works/WE' });
        assertEq('split refused at cap', capResult, false);
        assertEq('cap refusal unchanged state', fingerprint(h), capBefore);
        assertEq('mounted stays 4 at cap', h.mountedCount(), 4);

        /* Clicking an already-visible Secondary tab in the strip focuses it, does not promote it. */
        const urlBefore = h.hist.getHash();
        await h.ws.activateTab(B);
        let snapFocus = h.ws.snapshot();
        assertEq('activateTab on visible secondary focuses', snapFocus.focusedTabId, B);
        assertEq('activateTab on visible secondary keeps main', snapFocus.mainTabId, A);
        assertEq('activateTab on visible secondary keeps url', h.hist.getHash(), urlBefore);
        await h.ws.activateTab(C);
        assertEq('activateTab focuses C', h.ws.snapshot().focusedTabId, C);
        assertEq('activateTab C keeps url', h.hist.getHash(), urlBefore);

        /* Deep Make Main: promote D (deepest leaf) to Main; old Main A takes D's exact spot. */
        await h.ws.focusTab(D);
        const okMakeMain = await h.ws.makeMain(D);
        assert('deep make main ok', okMakeMain === true);
        snap = h.ws.snapshot();
        assertEq('deep make main new main', snap.mainTabId, D);
        assertEq('deep make main url', h.hist.getHash(), '#/works/WD');
        assertEq('deep make main focused', snap.focusedTabId, D);
        assertEq('deep make main B unaffected', snap.secondaryTree.first.tabId, B);
        assertEq('deep make main nested axis unaffected', snap.secondaryTree.second.axis, 'left-right');
        assertEq('deep make main nested first is C', snap.secondaryTree.second.first.tabId, C);
        assertEq('deep make main old main A took D spot', snap.secondaryTree.second.second.tabId, A);
        assertEq('deep make main mounted still 4', h.mountedCount(), 4);
        assert('deep make main A still mounted', h.isMounted(A));
        assert('deep make main B still mounted', h.isMounted(B));
        assert('deep make main C still mounted', h.isMounted(C));
        assert('deep make main D still mounted', h.isMounted(D));
        assertPersistable('deep make main persistable', snap);
        assertSecondaryLeavesTileable('deep make main leaves tileable', snap);

        /* Close-collapse: close C -> nested split collapses to a bare A leaf. */
        const ended = [];
        globalThis.prksDestroyTabContext = function (id) { ended.push('destroy ' + id); };
        globalThis.prksUnmountTabContext = function (id, reason) { ended.push(reason + ' ' + id); };
        await h.ws.closeTab(C);
        assertEq('close C destroys its page', ended.splice(0).join(), 'destroy ' + C);
        snap = h.ws.snapshot();
        assert('close C tree valid', !!snap.secondaryTree);
        assertEq('close C leaves B,A', [snap.secondaryTree.first.tabId, snap.secondaryTree.second.tabId].join(','), [B, A].join(','));
        assertEq('close C no redundant node', snap.secondaryTree.second.type, 'leaf');
        assert('close C context destroyed', !h.isMounted(C));
        assertEq('close C mounted now 3', h.mountedCount(), 3);
        assertEq('close C keeps focus on main', snap.focusedTabId, D);

        /* Hide/park B: B stays open as a parked tab, removed from the tree, tree normalizes to bare A leaf. */
        await h.ws.focusTab(B);
        const hideOk = await h.ws.hideLeaf(B);
        assert('hide leaf ok', hideOk === true);
        assertEq('hide leaf parks its page', ended.join(), 'park ' + B);
        delete globalThis.prksDestroyTabContext;
        delete globalThis.prksUnmountTabContext;
        snap = h.ws.snapshot();
        assertEq('hide leaf shows the panel of the page that has focus', h.life.panel.pop(), snap.focusedTabId);
        assertEq('hide leaf tree collapses to bare leaf', snap.secondaryTree.type, 'leaf');
        assertEq('hide leaf remaining is A', snap.secondaryTree.tabId, A);
        assert('hidden B logical tab still open', !!snap.tabs.find(function (t) { return t.id === B; }));
        assert('hidden B context parked (unmounted)', !h.isMounted(B));
        assertEq('hide leaf mounted now 2', h.mountedCount(), 2);
        assertEq('hide leaf focus moved off B', snap.focusedTabId, A);

        /* Reopen the parked B via an explicit split -- same tabId reused, no duplicate. */
        const tabCountBeforeReopen = snap.tabs.length;
        const reopenOk = await h.ws.splitLeaf(A, 'left-right', { tabId: B });
        assert('reopen parked B via split ok', !!reopenOk);
        snap = h.ws.snapshot();
        assertEq('reopen did not duplicate tab', snap.tabs.length, tabCountBeforeReopen);
        assertEq('reopen reused B tabId', snap.secondaryTree.second.tabId, B);
        assert('reopen B mounted again', h.isMounted(B));
    }

    {
        /* Global Hide split / Show split with a multi-leaf tree: atomic, all-or-nothing, tree preserved. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const A = h.ws.snapshot().mainTabId;
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        assertEq('setup mounted 3', h.mountedCount(), 3);

        h.setCanLeave(false);
        const hideDenied = await h.ws.setMode('stacked');
        assertEq('hide split denied', hideDenied, false);
        assertEq('hide split denied stays tiled', h.ws.snapshot().mode, 'tiled');
        assertEq('hide split denied mounted unchanged', h.mountedCount(), 3);
        assert('hide split denied B mounted', h.isMounted(B));
        assert('hide split denied C mounted', h.isMounted(C));

        h.setCanLeave(true);
        const hideOk = await h.ws.setMode('stacked');
        assert('hide split accepted', hideOk === true);
        let snap = h.ws.snapshot();
        assertEq('hide split stacked', snap.mode, 'stacked');
        assert('hide split tree preserved', !!snap.secondaryTree);
        assertEq('hide split tree still has B,C', [snap.secondaryTree.first.tabId, snap.secondaryTree.second.tabId].join(','), [B, C].join(','));
        assertEq('hide split mounted only main', h.mountedCount(), 1);
        assert('hide split A mounted', h.isMounted(A));

        const showOk = await h.ws.setMode('tiled');
        assert('show split accepted', showOk === true);
        snap = h.ws.snapshot();
        assertEq('show split tiled', snap.mode, 'tiled');
        assertEq('show split remounts both leaves', h.mountedCount(), 3);
        assert('show split B remounted', h.isMounted(B));
        assert('show split C remounted', h.isMounted(C));
    }

    {
        /* Closing an unfocused Secondary leaf must not steal focus. Hidden split stays on Main. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        assertEq('tiled close setup focus', h.ws.snapshot().focusedTabId, C);
        await h.ws.closeTab(B);
        let snap = h.ws.snapshot();
        assertEq('tiled unfocused close keeps focus', snap.focusedTabId, C);
        assert('tiled unfocused close validates', model.validateWorkspace(snap).ok);
        const hidden = makeHarness({ hash: '#/works/WA' });
        await hidden.ws.navigate('#/works/WB', { target: 'tile' });
        const hiddenMain = hidden.ws.snapshot().mainTabId;
        const hiddenLeaf = hidden.ws.snapshot().secondaryTree.tabId;
        await hidden.ws.splitLeaf(hiddenLeaf, 'top-bottom', { hash: '#/works/WC' });
        const hiddenOther = hidden.ws.snapshot().secondaryTree.second.tabId;
        await hidden.ws.setMode('stacked');
        await hidden.ws.closeTab(hiddenLeaf);
        snap = hidden.ws.snapshot();
        assertEq('hidden unfocused close focus is main', snap.focusedTabId, hiddenMain);
        assertEq('hidden unfocused close stays stacked', snap.mode, 'stacked');
        assert('hidden unfocused close kept other leaf', model.collectLeafTabIds(snap.secondaryTree).indexOf(hiddenOther) !== -1);
        assert('hidden unfocused close validates', model.validateWorkspace(snap).ok);
    }

    {
        /* Hide split must replan after leave approval. A ratio edit during the prompt survives. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        let releaseHide = null;
        h.setCanLeaveFn(function () {
            return new Promise(function (resolve) { releaseHide = resolve; });
        });
        const pendingHide = h.ws.setMode('stacked');
        await Promise.resolve();
        assertEq('ratio during hide approval', h.ws.setMainSplitRatio(0.42), 0.42);
        assertEq('still tiled during hide approval', h.ws.snapshot().mode, 'tiled');
        releaseHide(true);
        const hideAfterEdit = await pendingHide;
        assert('hide after deferred leave', hideAfterEdit === true);
        let snap = h.ws.snapshot();
        assertEq('deferred hide stacked', snap.mode, 'stacked');
        assertEq('deferred hide kept newer ratio', snap.mainSplitRatio, 0.42);
        assertEq('deferred hide focus main', snap.focusedTabId, snap.mainTabId);
        assert('deferred hide validates', model.validateWorkspace(snap).ok);

        const raced = makeHarness({ hash: '#/works/WA' });
        await raced.ws.navigate('#/works/WB', { target: 'tile' });
        const racedLeaf = raced.ws.snapshot().secondaryTree.tabId;
        const racedBefore = jsonClone(raced.ws.snapshot());
        let releaseRaced = null;
        raced.setCanLeaveFn(function () {
            return new Promise(function (resolve) { releaseRaced = resolve; });
        });
        const pendingRaced = raced.ws.setMode('stacked');
        await Promise.resolve();
        const promptsDuringHide = raced.canLeaveCalls();
        let closeSettled = false;
        const closePromise = raced.ws.closeTab(racedLeaf).then(function (value) {
            closeSettled = true;
            return value;
        });
        await Promise.resolve();
        await Promise.resolve();
        assert('close waits while hide is unresolved', closeSettled === false);
        assertEq('close does not open a second prompt', raced.canLeaveCalls(), promptsDuringHide);
        assertEq('close during hide leaves the mode', raced.ws.snapshot().mode, racedBefore.mode);
        assert('close during hide leaves the leaf', raced.ws.snapshot().tabs.some(function (t) { return t.id === racedLeaf; }));
        raced.setCanLeave(true);
        releaseRaced(false);
        const hideAfterClose = await pendingRaced;
        assertEq('rejected hide does not commit', hideAfterClose, false);
        const closedAfter = await closePromise;
        assert('close proceeds after hide rejects', closedAfter === true);
        snap = raced.ws.snapshot();
        assert('closed leaf stayed gone', snap.tabs.every(function (t) { return t.id !== racedLeaf; }));
        assertEq('close after rejected hide left no tree', snap.secondaryTree, null);
    }

    {
        /* Narrow fallback with 3 Secondary leaves: preserves the whole logical tree + ratios;
         * atomic across all mounted leaves (accepted case). */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const A = h.ws.snapshot().mainTabId;
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        await h.ws.splitLeaf(C, 'left-right', { hash: '#/works/WD' });
        const D = h.ws.snapshot().secondaryTree.second.second.tabId;
        const treeBefore = jsonClone(h.ws.snapshot().secondaryTree);
        assertEq('pre-narrow mounted 4', h.mountedCount(), 4);

        const narrowOk = await h.ws.setNarrowFallback(true);
        assert('narrow accepted', narrowOk === true);
        let snap = h.ws.snapshot();
        assertEq('narrow tree fully preserved', JSON.stringify(snap.secondaryTree), JSON.stringify(treeBefore));
        assertEq('narrow unmounts all secondary', h.mountedCount(), 1);
        assert('narrow A still mounted', h.isMounted(A));
        assertEq('narrow focus main', snap.focusedTabId, A);

        const wideOk = await h.ws.setNarrowFallback(false);
        assert('widen accepted', wideOk === true);
        snap = h.ws.snapshot();
        assertEq('widen remounts all 4', h.mountedCount(), 4);
        assert('widen B remounted', h.isMounted(B));
        assert('widen C remounted', h.isMounted(C));
        assert('widen D remounted', h.isMounted(D));
        assertEq('widen tree unchanged', JSON.stringify(snap.secondaryTree), JSON.stringify(treeBefore));
    }

    {
        /* Atomic narrow rejection: one leaf (the deepest) rejects leave -> nothing is parked,
         * the whole tree/mount set stays exactly as it was. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        await h.ws.splitLeaf(C, 'left-right', { hash: '#/works/WD' });
        const D = h.ws.snapshot().secondaryTree.second.second.tabId;
        const fpBefore = fingerprint(h);
        assertEq('pre-reject mounted 4', h.mountedCount(), 4);

        h.setCanLeave(false);
        const rejected = await h.ws.setNarrowFallback(true);
        assertEq('narrow rejected result', rejected, false);
        assertEq('narrow rejected fingerprint unchanged', fingerprint(h), fpBefore);
        assertEq('narrow rejected mounted still 4', h.mountedCount(), 4);
        assert('narrow rejected B still mounted', h.isMounted(B));
        assert('narrow rejected C still mounted', h.isMounted(C));
        assert('narrow rejected D still mounted', h.isMounted(D));
        assertEq('narrow rejected still tiled visually', h.ws.visualTiled(), true);

        h.setCanLeave(true);
        const accepted = await h.ws.setNarrowFallback(true);
        assert('narrow now accepted', accepted === true);
        assertEq('narrow accepted mounted 1', h.mountedCount(), 1);
    }

    {
        /* Split-right default placement and Main+first-Secondary stays a bare leaf (spec #8):
         * only recursion once an existing Secondary leaf is itself split. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        assertEq('first secondary stays bare leaf', h.ws.snapshot().secondaryTree.type, 'leaf');

        /* splitLeaf refuses a target that is not a current Secondary leaf. */
        const notALeaf = await h.ws.splitLeaf('tab-does-not-exist', 'left-right', { hash: '#/works/WZ' });
        assertEq('split refuses unknown target', notALeaf, false);

        /* splitLeaf refuses reusing a tabId that is Main. */
        const mainId = h.ws.snapshot().mainTabId;
        const secId = h.ws.snapshot().secondaryTree.tabId;
        const refuseMain = await h.ws.splitLeaf(secId, 'left-right', { tabId: mainId });
        assertEq('split refuses reusing main tab', refuseMain, false);

        /* Route-capability is a state-API invariant, not just a UI affordance: tileTab() and
         * splitLeaf({tabId}) must reject inserting a parked tab whose route cannot be tiled,
         * without any tree mutation, mounting, or duplication. */
        await h.ws.navigate('#/folders', { target: 'new-tab', activate: false });
        const folderTab = h.ws.snapshot().tabs[h.ws.snapshot().tabs.length - 1].id;
        const guardFpBefore = fingerprint(h);
        const guardMountBefore = h.mountedCount();
        const rejectedTileTab = await h.ws.tileTab(folderTab);
        assertEq('tileTab rejects unsupported route', rejectedTileTab, false);
        assertEq('tileTab rejection unchanged state', fingerprint(h), guardFpBefore);
        const rejectedSplitLeaf = await h.ws.splitLeaf(secId, 'left-right', { tabId: folderTab });
        assertEq('splitLeaf rejects unsupported route', rejectedSplitLeaf, false);
        assertEq('splitLeaf rejection unchanged state', fingerprint(h), guardFpBefore);
        assertEq('route guard mounted unchanged', h.mountedCount(), guardMountBefore);
        assert('route guard folder tab not mounted', !h.isMounted(folderTab));
    }

    {
        /* Main-close on a recursive tree (spec): Main A, Secondary B / (C | D). Closing A
         * promotes the deterministic first Secondary leaf (B) into Main's exact position and
         * removes only that one leaf from the tree -- every OTHER Secondary leaf (C, D) stays
         * exactly where it was: same tree position, still mounted, TabContext untouched. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const A = h.ws.snapshot().mainTabId;
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        await h.ws.splitLeaf(C, 'left-right', { hash: '#/works/WD' });
        const D = h.ws.snapshot().secondaryTree.second.second.tabId;
        assertEq('main-close setup mounted 4', h.mountedCount(), 4);

        const mountBefore = h.life.mount.length;
        const parkBefore = h.life.park.length;
        const destroyBefore = h.life.destroy.length;

        const closed = await h.ws.closeTab(A);
        assert('close main ok', closed === true);
        const snap = h.ws.snapshot();
        assertEq('close main promotes B', snap.mainTabId, B);
        assertEq('close main focuses B', snap.focusedTabId, B);
        assertEq('close main stays tiled', snap.mode, 'tiled');
        assertEq('close main url is B', h.hist.getHash(), '#/works/WB');
        assertEq('close main leaves C,D', snap.secondaryTree.first.tabId, C);
        assertEq('close main second leaf D', snap.secondaryTree.second.tabId, D);
        assertEq('close main tree still split', snap.secondaryTree.type, 'split');
        assertEq('close main mounted 3', h.mountedCount(), 3);
        assert('close main A destroyed', !h.isMounted(A));
        assert('close main B mounted (now Main)', h.isMounted(B));
        assert('close main C untouched (mounted)', h.isMounted(C));
        assert('close main D untouched (mounted)', h.isMounted(D));
        /* C and D must never be mounted/parked/destroyed just because Main closed. */
        assertEq('close main C,D not re-mounted', h.life.mount.length, mountBefore);
        assertEq('close main C,D not parked', h.life.park.length, parkBefore);
        assertEq('close main only A destroyed', h.life.destroy.length, destroyBefore + 1);
        assertEq('close main last destroy is A', h.life.destroy[h.life.destroy.length - 1], A);
    }

    {
        /* The plain one-Secondary case is unaffected by the recursive-close fix (spec #6):
         * Main A | Secondary B, close A -> B becomes Main, secondaryTree becomes null, stacked. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.closeTab(h.ws.snapshot().mainTabId);
        const snap = h.ws.snapshot();
        assertEq('single-secondary close main promotes B', snap.mainTabId, B);
        assertEq('single-secondary close main tree null', snap.secondaryTree, null);
        assertEq('single-secondary close main stacked', snap.mode, 'stacked');
    }

    {
        /* Batch close (closeTabsToTheRight/closeOtherTabs) must apply the same principle:
         * only the leaves actually requested to close are removed; an unrelated surviving
         * Secondary leaf is never parked/remounted, and the tree normalizes correctly whether
         * or not the kept anchor is itself a promoted Secondary leaf. */
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const A = h.ws.snapshot().mainTabId;
        const B = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(B, 'top-bottom', { hash: '#/works/WC' });
        const C = h.ws.snapshot().secondaryTree.second.tabId;
        await h.ws.navigate('#/folders', { target: 'new-tab', activate: false }); // K: parked anchor
        const K = h.ws.snapshot().tabs[h.ws.snapshot().tabs.length - 1].id;
        assertEq('batch setup mounted 3', h.mountedCount(), 3);

        /* closeOtherTabs(K): closes everything except K, including Main (A) and every
         * Secondary leaf (B, C) -- none of them are "unrelated survivors" here, so this just
         * exercises the ordinary closingMain + keepId-not-a-leaf path. */
        const closedOthers = await h.ws.closeOtherTabs(K);
        assert('close others (K kept) ok', closedOthers === true);
        const snapOthers = h.ws.snapshot();
        assertEq('close others promotes K to main', snapOthers.mainTabId, K);
        assertEq('close others collapses (no leaves left)', snapOthers.secondaryTree, null);
        assertEq('close others stacked', snapOthers.mode, 'stacked');
        assertEq('close others tab count', snapOthers.tabs.length, 1);

        /* Construct a tab order where Main is among "tabs to the right" of the anchor, and two
         * unrelated Secondary leaves that are NOT being closed survive before the anchor. */
        const h2 = makeHarness({ hash: '#/works/WA' });
        await h2.ws.navigate('#/works/WB', { target: 'tile' }); // A idx0 (main), B idx1 (leaf)
        const A2 = h2.ws.snapshot().mainTabId;
        const B2 = h2.ws.snapshot().secondaryTree.tabId;
        await h2.ws.navigate('#/works/WK', { target: 'new-tab', activate: false }); // K idx2 (anchor, parked)
        const K2 = h2.ws.snapshot().tabs[2].id;
        await h2.ws.splitLeaf(B2, 'top-bottom', { hash: '#/works/WD' }); // D idx3 (leaf)
        const D2 = h2.ws.snapshot().secondaryTree.second.tabId;
        await h2.ws.makeMain(D2); // Main becomes D (idx3); A takes D's old leaf position (idx0)
        assertEq('batch setup main is D', h2.ws.snapshot().mainTabId, D2);
        assertEq('batch setup tree is B,A', [h2.ws.snapshot().secondaryTree.first.tabId, h2.ws.snapshot().secondaryTree.second.tabId].join(','), [B2, A2].join(','));
        await h2.ws.navigate('#/works/WE', { target: 'new-tab', activate: false }); // E idx4 (also closes)
        assertEq('batch setup mounted 3', h2.mountedCount(), 3);

        const mount2Before = h2.life.mount.length;
        const park2Before = h2.life.park.length;
        const closedRight = await h2.ws.closeTabsToTheRight(K2);
        assert('close to right (K2 kept, Main among closed) ok', closedRight === true);
        const snap2 = h2.ws.snapshot();
        assertEq('close to right promotes K2 to main', snap2.mainTabId, K2);
        assertEq('close to right tab count', snap2.tabs.length, 3);
        assertEq('close to right tree untouched (B first)', snap2.secondaryTree.first.tabId, B2);
        assertEq('close to right tree untouched (A second)', snap2.secondaryTree.second.tabId, A2);
        /* K2 itself newly mounts (it was parked, now promoted to Main) -- but B2/A2, the
         * unrelated surviving Secondary leaves, must not be touched by that promotion. */
        assertEq('close to right only K2 newly mounted', h2.life.mount.length, mount2Before + 1);
        assertEq('close to right last mount is K2', h2.life.mount[h2.life.mount.length - 1], K2);
        assertEq('close to right unrelated leaves not parked', h2.life.park.length, park2Before);
        assert('close to right B2 still mounted', h2.isMounted(B2));
        assert('close to right A2 (now a leaf) still mounted', h2.isMounted(A2));
        assert('close to right D destroyed', !h2.isMounted(D2));
    }

    {
        /* ---- Canonical tab-strip reorder (drag-and-drop workspace management #5/#9/#48) ---- */
        const r = makeHarness({ hash: '#/works/WA' });
        await r.ws.navigate('#/works/WB', { target: 'tile' }); // A main, B Secondary leaf
        const rA = r.ws.snapshot().mainTabId;
        const rB = r.ws.snapshot().secondaryTree.tabId;
        await r.ws.navigate('#/works/WC', { target: 'new-tab', activate: false }); // C parked
        const rC = r.ws.snapshot().tabs[2].id;
        await r.ws.navigate('#/works/WD', { target: 'new-tab', activate: false }); // D parked
        const rD = r.ws.snapshot().tabs[3].id;
        assertEq('reorder setup order', r.ws.snapshot().tabs.map((t) => t.id).join(','), [rA, rB, rC, rD].join(','));

        const rMountBefore = r.mountedCount();
        const rRendersBefore = r.renders.length;
        const rTreeBefore = JSON.stringify(r.ws.snapshot().secondaryTree);
        assert('reorder C before B', r.ws.reorderTab(rC, rB));
        const afterReorder = r.ws.snapshot();
        assertEq('reorder C before B order', afterReorder.tabs.map((t) => t.id).join(','), [rA, rC, rB, rD].join(','));
        assertEq('reorder does not change mainTabId', afterReorder.mainTabId, rA);
        assertEq('reorder does not change focusedTabId', afterReorder.focusedTabId, rB);
        assertEq('reorder does not change secondaryTree', JSON.stringify(afterReorder.secondaryTree), rTreeBefore);
        assertEq('reorder does not mount/unmount', r.mountedCount(), rMountBefore);
        assertEq('reorder causes no render/route change', r.renders.length, rRendersBefore);

        assert('reorder to end (beforeTabId null)', r.ws.reorderTab(rC, null));
        assertEq('reorder to end order', r.ws.snapshot().tabs.map((t) => t.id).join(','), [rA, rB, rD, rC].join(','));

        assert('reorder self is a no-op-false', !r.ws.reorderTab(rC, rC));
        assert('reorder missing tab declines', !r.ws.reorderTab('nope', rA));
        assertEq('reorder declines leave order unchanged', r.ws.snapshot().tabs.map((t) => t.id).join(','), [rA, rB, rD, rC].join(','));

        /* ---- moveTabStep: swap-with-neighbor, the keyboard/menu Move left/right primitive,
         * built on the very same reorderTab (#43/#48) ---- */
        const step = makeHarness({ hash: '#/works/WA' });
        await step.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
        await step.ws.navigate('#/works/WC', { target: 'new-tab', activate: false });
        await step.ws.navigate('#/works/WD', { target: 'new-tab', activate: false });
        const [sA, sB, sC, sD] = step.ws.snapshot().tabs.map((t) => t.id);
        assert('moveTabStep left at start declines', !step.ws.moveTabStep(sA, 'left'));
        assert('moveTabStep right at end declines', !step.ws.moveTabStep(sD, 'right'));
        assert('moveTabStep left swaps with left neighbor', step.ws.moveTabStep(sC, 'left'));
        assertEq('moveTabStep left result', step.ws.snapshot().tabs.map((t) => t.id).join(','), [sA, sC, sB, sD].join(','));
        assert('moveTabStep right swaps with right neighbor', step.ws.moveTabStep(sB, 'right'));
        assertEq('moveTabStep right result', step.ws.snapshot().tabs.map((t) => t.id).join(','), [sA, sC, sD, sB].join(','));

        /* ---- movePane: atomic spatial reposition of a visible Secondary leaf (#17-21/#25/#41) ---- */
        const mp = makeHarness({ hash: '#/works/WA' });
        await mp.ws.navigate('#/works/WB', { target: 'tile' }); // Main A | Secondary B
        const mpA = mp.ws.snapshot().mainTabId;
        const mpB = mp.ws.snapshot().secondaryTree.tabId;
        await mp.ws.splitLeaf(mpB, 'left-right', { hash: '#/works/WC' }); // B | C
        const mpC = mp.ws.snapshot().secondaryTree.second.tabId;
        await mp.ws.splitLeaf(mpC, 'top-bottom', { hash: '#/works/WD' }); // B | (C over D)
        const mpD = mp.ws.snapshot().secondaryTree.second.second.tabId;
        await mp.ws.focusTab(mpD);
        assertEq('movePane setup mounted 4', mp.mountedCount(), 4);

        const mpMountBefore = mp.life.mount.length;
        const mpParkBefore = mp.life.park.length;
        const mpDestroyBefore = mp.life.destroy.length;
        const mpRendersBefore = mp.renders.length;
        const mpLeaveBefore = mp.canLeaveCalls();
        const mpRootId = mp.ws.snapshot().secondaryTree.id;
        assert('movePane D above B', mp.ws.movePane(mpD, mpB, 'top-bottom', 'first'));
        const mpSnap = mp.ws.snapshot();
        assertEq('movePane result order', tree.collectLeafTabIds(mpSnap.secondaryTree).join(','), [mpD, mpB, mpC].join(','));
        /* B's leaf position is replaced in-place by a new nested split(D, B); C -- never
         * involved in the move -- keeps its exact prior position as the outer split's second
         * child, and the outer (unaffected) split node keeps its original id (spec #18). */
        assertEq('movePane D moved above B (nested)', mpSnap.secondaryTree.first.first.tabId, mpD);
        assertEq('movePane B nested below D', mpSnap.secondaryTree.first.second.tabId, mpB);
        assertEq('movePane C untouched as outer second', mpSnap.secondaryTree.second.tabId, mpC);
        assertEq('movePane preserves unaffected outer split id', mpSnap.secondaryTree.id, mpRootId);
        /* Moving a pane is not a leave operation (#21): no context mounts, parks, destroys,
         * leave-preflight calls, or route renders -- only the tree structure changed. */
        assertEq('movePane mounts nothing new', mp.life.mount.length, mpMountBefore);
        assertEq('movePane parks nothing', mp.life.park.length, mpParkBefore);
        assertEq('movePane destroys nothing', mp.life.destroy.length, mpDestroyBefore);
        assertEq('movePane triggers no render/route change', mp.renders.length, mpRendersBefore);
        assertEq('movePane runs no leave preflight', mp.canLeaveCalls(), mpLeaveBefore);
        assertEq('movePane still mounted 4', mp.mountedCount(), 4);
        /* Focus ownership is untouched by a spatial move alone (#41): D was focused before the
         * move and remains focused purely because geometry changed, not because of a new
         * activation semantic. */
        assertEq('movePane preserves prior focus', mpSnap.focusedTabId, mpD);

        assert('movePane self is invalid', !mp.ws.movePane(mpB, mpB, 'left-right', 'second'));
        assert('movePane Main as source is invalid', !mp.ws.movePane(mpA, mpB, 'left-right', 'second'));
        assert('movePane Main as target is invalid', !mp.ws.movePane(mpB, mpA, 'left-right', 'second'));
        assert('movePane missing leaf is invalid', !mp.ws.movePane(mpB, 'nope', 'left-right', 'second'));
        assertEq('movePane rejects leave tree unchanged', JSON.stringify(mp.ws.snapshot().secondaryTree), JSON.stringify(mpSnap.secondaryTree));

        /* Spatial pane drag/move is unavailable while the physical layout is narrow (#37): no
         * Secondary geometry is visible to move within, so movePane must decline without
         * mutating anything, even though the tree still structurally contains both leaves. */
        await mp.ws.setNarrowFallback(true);
        assert('movePane declines under narrow fallback', !mp.ws.movePane(mpD, mpC, 'left-right', 'second'));
        await mp.ws.setNarrowFallback(false);
    }

    /* Production announce() sighted status (issue #135): stub document + timers so we exercise
     * the real module helpers without a browser. Helpers stay local to this block so they do
     * not duplicate other selftests' record/assert boilerplate as new Sonar duplication.
     * Live-region restore is deferred (setTimeout 0) so repeated identical messages re-fire. */
    {
        const live = { id: 'prks-workspace-live', textContent: '' };
        const statusText = { textContent: '' };
        const statusAction = { textContent: '', hidden: true };
        const status = {
            id: 'prks-workspace-status',
            hidden: true,
            querySelector: selector => selector === '[data-prks-status-text]' ? statusText : statusAction,
        };
        const timers = [];
        const prevDoc = globalThis.document;
        const prevSet = globalThis.setTimeout;
        const prevClear = globalThis.clearTimeout;
        function flushLiveRestores() {
            timers.filter(function (t) { return !t.cleared && t.delay === 0; }).forEach(function (t) {
                t.cleared = true;
                t.fn();
            });
        }
        function activeStatusTimers() {
            return timers.filter(function (t) { return !t.cleared && t.delay !== 0; }).length;
        }
        globalThis.document = {
            getElementById: function (id) {
                if (id === 'prks-workspace-live') return live;
                if (id === 'prks-workspace-status') return status;
                return null;
            },
        };
        globalThis.setTimeout = function (fn, delay) {
            const h = { fn: fn, delay: Number(delay) || 0, cleared: false };
            timers.push(h);
            return h;
        };
        globalThis.clearTimeout = function (h) {
            if (h) h.cleared = true;
        };
        try {
            const msg = wsApi.prksWorkspaceNarrowSplitMessageForTest;
            assert('narrow message copy', typeof msg === 'string' && msg.indexOf('wider workspace') !== -1);
            assert('announce test seam', typeof wsApi.prksWorkspaceAnnounceForTest === 'function');
            wsApi.prksWorkspaceAnnounceForTest('', 'narrow');
            assertEq('narrow live cleared pending restore', live.textContent, '');
            flushLiveRestores();
            assertEq('narrow live text', live.textContent, msg);
            assertEq('narrow status text', statusText.textContent, msg);
            assertEq('narrow status shown', status.hidden, false);
            assertEq('narrow one status timer', activeStatusTimers(), 1);
            wsApi.prksWorkspaceAnnounceForTest('', 'narrow');
            flushLiveRestores();
            assertEq('narrow dedup one status timer', activeStatusTimers(), 1);
            assertEq('narrow repeated live text', live.textContent, msg);
            wsApi.prksWorkspaceAnnounceForTest('Work A', 'split');
            flushLiveRestores();
            assertEq('split live text', live.textContent, 'Opened Work A in split view');
            assertEq('split clears status', statusText.textContent, '');
            assertEq('split hides status', status.hidden, true);
            wsApi.prksWorkspaceAnnounceForTest('', 'narrow');
            flushLiveRestores();
            timers.filter(function (t) { return !t.cleared; }).forEach(function (t) {
                t.cleared = true;
                t.fn();
            });
            assertEq('timer clears status text', statusText.textContent, '');
            assertEq('timer hides status', status.hidden, true);
            wsApi.prksWorkspaceAnnounceForTest('', 'cap');
            flushLiveRestores();
            assert('cap live only', live.textContent.indexOf('Maximum of 4') !== -1);
            assertEq('cap status empty', statusText.textContent, '');
        } finally {
            globalThis.document = prevDoc;
            globalThis.setTimeout = prevSet;
            globalThis.clearTimeout = prevClear;
        }
    }

    {
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const secondary = h.ws.snapshot().secondaryTree.tabId;
        const main = h.ws.snapshot().mainTabId;
        const calls = h.canLeaveCalls();
        assert('focus secondary does not leave', h.ws.focusTab(secondary) === true);
        assert('focus main does not leave', h.ws.focusTab(main) === true);
        assertEq('focus between panes does not prompt', h.canLeaveCalls(), calls);
    }

    {
        const h = makeHarness({ hash: '#/works/WA' });
        await h.ws.navigate('#/works/WB', { target: 'tile' });
        const leaf = h.ws.snapshot().secondaryTree.tabId;
        await h.ws.splitLeaf(leaf, 'top-bottom', { hash: '#/works/WC' });
        const before = jsonClone(h.ws.snapshot());
        const resolvers = [];
        h.setCanLeaveFn(function () {
            return new Promise(function (resolve) { resolvers.push(resolve); });
        });
        const pending = h.ws.setMode('stacked');
        await Promise.resolve();
        assertEq('batch asks the first leaf first', resolvers.length, 1);
        resolvers[0](true);
        await Promise.resolve();
        assertEq('batch asks the second leaf before mutation', resolvers.length, 2);
        assertEq('batch stays tiled until every leave settles', h.ws.snapshot().mode, 'tiled');
        resolvers[1](false);
        const rejected = await pending;
        assertEq('batch reject result', rejected, false);
        assertEq('batch reject keeps mode', h.ws.snapshot().mode, before.mode);
        assertEq('batch reject keeps tree', JSON.stringify(h.ws.snapshot().secondaryTree), JSON.stringify(before.secondaryTree));

        const both = makeHarness({ hash: '#/works/WA' });
        await both.ws.navigate('#/works/WB', { target: 'tile' });
        const bothLeaf = both.ws.snapshot().secondaryTree.tabId;
        await both.ws.splitLeaf(bothLeaf, 'top-bottom', { hash: '#/works/WC' });
        const bothResolvers = [];
        let mutated = false;
        both.setCanLeaveFn(function () {
            return new Promise(function (resolve) { bothResolvers.push(resolve); });
        });
        const bothPending = both.ws.setMode('stacked');
        await Promise.resolve();
        bothResolvers[0](true);
        await Promise.resolve();
        assertEq('both-accept still tiled after the first', both.ws.snapshot().mode, 'tiled');
        assert('both-accept has not mutated', mutated === false);
        bothResolvers[1](true);
        const bothResult = await bothPending;
        mutated = bothResult === true;
        assert('both-accept hides only after the second', mutated);
        assertEq('both-accept stacked', both.ws.snapshot().mode, 'stacked');
    }

    {
        const h = makeHarness({ hash: '#/folders' });
        const resolvers = [];
        h.setCanLeaveFn(function () {
            return new Promise(function (resolve) { resolvers.push(resolve); });
        });
        const first = h.ws.navigate('#/works/W1');
        await Promise.resolve();
        assertEq('first navigation prompts once', resolvers.length, 1);
        const second = h.ws.navigate('#/works/W2');
        await Promise.resolve();
        await Promise.resolve();
        assertEq('second navigation does not prompt yet', resolvers.length, 1);
        assertEq('unresolved navigation keeps the route', h.ws.snapshot().tabs[0].route, '#/folders');
        resolvers[0](true);
        await first;
        await Promise.resolve();
        assertEq('accepted navigation prompts the waiter next', resolvers.length, 2);
        assertEq('only the accepted navigation replaced the route', h.ws.snapshot().tabs[0].route, '#/works/W1');
        resolvers[1](false);
        const secondResult = await second;
        assertEq('rejected waiter result', secondResult, false);
        assertEq('rejected waiter leaves the accepted route', h.ws.snapshot().tabs[0].route, '#/works/W1');
    }

    {
        /* Popstate claims the history route inside the leave commit and waits
         * for the detail render only after that lock is released. A later
         * navigation on the same owner can start while the request is open. */
        async function tickUntil(pred) {
            for (let i = 0; i < 30; i++) {
                if (pred()) return true;
                await Promise.resolve();
            }
            return false;
        }

        const releases = [];
        let holdRender = false;
        const h = makeHarness({
            hash: '#/folders',
            onRender: function () {
                if (!holdRender) return undefined;
                return new Promise(function (resolve) {
                    releases.push(resolve);
                });
            },
        });
        await h.ws.navigate('#/works/W1');
        await h.ws.navigate('#/works/W2');
        const rendersBefore = h.renders.length;
        const leavesBefore = h.canLeaveCalls();
        holdRender = true;
        assert('popstate history back', h.hist.back() === true);
        let popSettled = false;
        const popPromise = Promise.resolve(h.ws.handlePopState(h.hist.getState())).then(function (value) {
            popSettled = true;
            return value;
        });
        assert(
            'popstate render started while its request is open',
            await tickUntil(function () {
                return h.renders.length === rendersBefore + 1 && h.canLeaveCalls() === leavesBefore + 1;
            })
        );
        const claimed = h.ws.snapshot().tabs.find(function (tab) {
            return tab.id === h.ws.snapshot().mainTabId;
        });
        assertEq('popstate claimed the history route before the request finished', claimed.route, '#/works/W1');
        await Promise.resolve();
        assert('popstate render is still pending', popSettled === false);
        const second = h.ws.navigate('#/people/P9');
        assert(
            'second navigation begins while the popstate request is pending',
            await tickUntil(function () {
                return h.canLeaveCalls() === leavesBefore + 2;
            })
        );
        assert('popstate request still pending after the second navigation starts', popSettled === false);
        releases.forEach(function (release) {
            release();
        });
        assert('popstate finishes after its request', (await popPromise) === true);
        assert('second navigation is not rejected while the popstate request was open', (await second) !== false);
        assertEq(
            'second navigation replaced the route',
            h.ws.snapshot().tabs.find(function (tab) {
                return tab.id === h.ws.snapshot().mainTabId;
            }).route,
            '#/people/P9'
        );

        const secReleases = [];
        let holdSec = false;
        const sec = makeHarness({
            hash: '#/works/WA',
            onRender: function () {
                if (!holdSec) return undefined;
                return new Promise(function (resolve) {
                    secReleases.push(resolve);
                });
            },
        });
        await sec.ws.navigate('#/works/WB', { target: 'tile' });
        const secondaryId = sec.ws.snapshot().secondaryTree.tabId;
        await sec.ws.navigate('#/works/WB2', { tabId: secondaryId });
        const secRendersBefore = sec.renders.length;
        const secLeavesBefore = sec.canLeaveCalls();
        holdSec = true;
        let secPopSettled = false;
        const secPop = Promise.resolve(
            sec.ws.handlePopState({
                prksWorkspace: { v: 1, tabId: secondaryId, route: '#/works/WB', historyIndex: 0 },
            })
        ).then(function (value) {
            secPopSettled = true;
            return value;
        });
        assert(
            'secondary popstate render started while its request is open',
            await tickUntil(function () {
                return sec.renders.length === secRendersBefore + 1 && sec.canLeaveCalls() === secLeavesBefore + 1;
            })
        );
        const secTab = sec.ws.snapshot().tabs.find(function (tab) {
            return tab.id === secondaryId;
        });
        assertEq('secondary popstate claimed the history route', secTab.route, '#/works/WB');
        await Promise.resolve();
        assert('secondary popstate render is still pending', secPopSettled === false);
        const secNext = sec.ws.navigate('#/works/WB3', { tabId: secondaryId });
        assert(
            'second secondary navigation begins while the popstate request is pending',
            await tickUntil(function () {
                return sec.canLeaveCalls() === secLeavesBefore + 2;
            })
        );
        assert('secondary popstate request still pending after the next navigation starts', secPopSettled === false);
        secReleases.forEach(function (release) {
            release();
        });
        assert('secondary popstate finishes after its request', (await secPop) === true);
        assert('second secondary navigation is not rejected', (await secNext) !== false);
        assertEq(
            'second secondary navigation replaced the route',
            sec.ws.snapshot().tabs.find(function (tab) {
                return tab.id === secondaryId;
            }).route,
            '#/works/WB3'
        );
    }

    {
        const h = makeHarness({ hash: '#/folders' });
        const mainId = h.ws.snapshot().mainTabId;
        let current = { tabId: mainId, generation: 1, destroyed: false };
        globalThis.prksGetTabContext = function (id) {
            if (id === mainId) return current;
            return { tabId: id, generation: 1, destroyed: false };
        };
        try {
            let release = null;
            h.setCanLeaveFn(function () {
                return new Promise(function (resolve) { release = resolve; });
            });
            const pending = h.ws.navigate('#/works/WSTALE');
            await Promise.resolve();
            current = { tabId: mainId, generation: 1, destroyed: false };
            release(true);
            const result = await pending;
            assertEq('stale confirmation does not navigate', result, false);
            assertEq('stale confirmation keeps the route', h.ws.snapshot().tabs[0].route, '#/folders');

            current = { tabId: mainId, generation: 2, destroyed: false };
            let releaseDestroyed = null;
            h.setCanLeaveFn(function () {
                return new Promise(function (resolve) { releaseDestroyed = resolve; });
            });
            const pendingDestroyed = h.ws.navigate('#/works/WGONE');
            await Promise.resolve();
            current.destroyed = true;
            releaseDestroyed(true);
            const destroyedResult = await pendingDestroyed;
            assertEq('destroyed confirmation does not navigate', destroyedResult, false);
            assertEq('destroyed confirmation keeps the route', h.ws.snapshot().tabs[0].route, '#/folders');
        } finally {
            delete globalThis.prksGetTabContext;
        }
    }

    {
        const vm = require('vm');
        const fs = require('fs');
        function extractFunction(source, name) {
            const marker = 'function ' + name + '(';
            const start = source.indexOf(marker);
            if (start < 0) throw new Error('missing ' + name);
            let i = source.indexOf('{', start);
            let depth = 0;
            let quote = '';
            for (; i < source.length; i++) {
                const ch = source[i];
                if (quote) {
                    if (ch === '\\') { i += 1; continue; }
                    if (ch === quote) quote = '';
                    continue;
                }
                if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
                if (ch === '{') depth += 1;
                else if (ch === '}') {
                    depth -= 1;
                    if (depth === 0) return source.slice(start, i + 1);
                }
            }
            throw new Error('unclosed ' + name);
        }
        function installProbe(file, name, id, order) {
            const source = fs.readFileSync(path.join(rootDir, file), 'utf8');
            const sandbox = { prksI18n: globalThis.prksI18n, document: { getElementById: function () { return null; } } };
            vm.createContext(sandbox);
            vm.runInContext(extractFunction(source, name) + '\nthis.assess = ' + name + ';', sandbox);
            globalThis.prksTabLeave.registerProbe({ id: id, order: order, assess: sandbox.assess });
            return sandbox;
        }
        const person = installProbe('frontend/js/components/people.js', 'prksAssessPersonProfileLeave', 'person-profile', 20);
        const work = installProbe('frontend/js/ui.js', 'prksAssessWorkMetadataLeave', 'work-metadata', 30);
        person.prksPersonProfileDraftIsDirty = function () { return true; };
        person.prksRightPanelOwnedBy = function () { return false; };
        let personKept = 0;
        person.prksConfirmUnsavedRouteLeave = function (options) {
            personKept += 1;
            person.lastMessage = options.message;
            return Promise.resolve(false);
        };
        work.prksCaptureWorkMetaDraft = function () {};
        work.prksWorkMetaDraftIsDirty = function () { return true; };
        let workKept = 0;
        work.prksConfirmUnsavedRouteLeave = function (options) {
            workKept += 1;
            work.lastMessage = options.message;
            return Promise.resolve(false);
        };
        const owner = { id: 'draft-owner', generation: 1, destroyed: false, route: '#/people/P1' };
        function draftAttempt(ctx, destination) {
            return globalThis.prksTabLeave.run({
                ownerId: owner.id,
                destination: destination,
                transition: 'route-replace',
                capture: function () {
                    return { ownerId: owner.id, generation: owner.generation, token: owner };
                },
                still: function (snap) {
                    return snap.token === owner && !owner.destroyed && owner.generation === snap.generation;
                },
                assess: function () {
                    return globalThis.prksTabLeave.assessOwner(ctx, destination);
                },
                commit: function () {
                    owner.route = destination;
                    return true;
                },
            });
        }
        const personCtx = {
            ui: { personDetailEditing: true, personProfileDraft: { personId: 'P1' } },
            lastResolvedRoute: { name: 'person', canonicalHash: '#/people/P1' },
            getEntity: function () { return { id: 'P1' }; },
            generation: 1,
        };
        const personDenied = await draftAttempt(personCtx, '#/folders');
        assertEq('dirty person profile rejects', personDenied.status, 'rejected-unsaved-edit');
        assertEq('dirty person profile keeps the route', owner.route, '#/people/P1');
        assertEq('dirty person profile uses the styled confirm', person.lastMessage,
            'Your unsaved Person profile changes will be discarded.');
        assertEq('dirty person profile asked once', personKept, 1);

        person.prksConfirmUnsavedRouteLeave = function () { return Promise.resolve(true); };
        const personAccepted = await draftAttempt(personCtx, '#/folders');
        assertEq('discarded person profile is approved', personAccepted.status, 'approved');
        assertEq('discarded person profile replaces once', owner.route, '#/folders');

        owner.route = '#/works/W1';
        const workCtx = {
            ui: { workDetailsMode: 'metadata' },
            lastResolvedRoute: { name: 'work', canonicalHash: '#/works/W1' },
            getEntity: function () { return { id: 'W1' }; },
        };
        const workDenied = await draftAttempt(workCtx, '#/folders');
        assertEq('dirty work metadata rejects', workDenied.status, 'rejected-unsaved-edit');
        assertEq('dirty work metadata keeps the route', owner.route, '#/works/W1');
        assertEq('dirty work metadata uses the styled confirm', work.lastMessage,
            'Your unsaved Work metadata changes will be discarded.');
        assertEq('dirty work metadata asked once', workKept, 1);
        assertEq('person probe does not run for a work draft', personKept, 1);
    }

    {
        const h = makeHarness({ hash: '#/folders' });
        const calls = h.canLeaveCalls();
        await h.ws.navigate('#/works/WONCE');
        assertEq('clean navigation asks once', h.canLeaveCalls(), calls + 1);
        const last = h.renders[h.renders.length - 1];
        assert('approved navigation renders with leave already decided', !!(last && last.leaveApproved === true));
    }

    {
        /* Production has no second leave implementation. Without the injected
         * seam, a missing or partial prksTabLeave rejects navigation, parking,
         * and destruction. deps.canLeave remains the only test seam. */
        const savedEngine = globalThis.prksTabLeave;
        const savedGet = globalThis.prksGetTabContext;
        const contexts = Object.create(null);
        try {
            globalThis.prksGetTabContext = function (tabId) {
                if (!contexts[tabId]) {
                    contexts[tabId] = {
                        id: tabId,
                        tabId: tabId,
                        generation: 1,
                        destroyed: false,
                        mounted: false,
                    };
                }
                return contexts[tabId];
            };
            const h = makeHarness({ hash: '#/folders', productionLeave: true });
            const opened = await h.ws.navigate('#/works/W-ENGINE');
            assert('complete leave engine still approves production navigation', opened !== false);
            assertEq('complete leave engine applies the route', h.ws.snapshot().tabs[0].route, '#/works/W-ENGINE');
            await h.ws.navigate('#/works/WB', { target: 'tile' });
            const snapReady = h.ws.snapshot();
            const mainId = snapReady.mainTabId;
            const secondaryId = snapReady.secondaryTree && snapReady.secondaryTree.tabId;
            assert('complete leave engine tiled a secondary', !!secondaryId);
            const rendersBefore = h.renders.length;
            const parkedBefore = h.life.park.length;
            const destroyedBefore = h.life.destroy.length;

            delete globalThis.prksTabLeave;
            const missed = await h.ws.navigate('#/works/W-MISSING');
            assertEq('missing leave engine rejects navigation', missed, false);
            assertEq('missing leave engine keeps the route', h.ws.snapshot().tabs[0].route, '#/works/W-ENGINE');
            assertEq('missing leave engine does not render', h.renders.length, rendersBefore);
            const activated = await h.ws.openTab('#/works/W-ACT', { activate: true });
            assertEq('missing leave engine rejects activated open', activated, false);
            assertEq('missing leave engine does not park Main', h.life.park.length, parkedBefore);
            assertEq('missing leave engine keeps Main', h.ws.snapshot().mainTabId, mainId);
            const closed = await h.ws.closeTab(mainId);
            assertEq('missing leave engine rejects Main close', closed, false);
            assert('missing leave engine does not destroy Main', h.ws.snapshot().tabs.some(function (tab) {
                return tab.id === mainId;
            }));
            assertEq('missing leave engine destroy count unchanged', h.life.destroy.length, destroyedBefore);
            const hidden = await h.ws.setMode('stacked');
            assertEq('missing leave engine rejects hide split', hidden, false);
            assertEq('missing leave engine stays tiled', h.ws.snapshot().mode, 'tiled');
            assert('missing leave engine keeps the secondary mounted', h.isMounted(secondaryId));

            let engineCalled = false;
            globalThis.prksTabLeave = {
                run: function () {
                    engineCalled = true;
                    return Promise.resolve({ status: 'approved', value: true });
                },
            };
            const partial = await h.ws.navigate('#/works/W-PARTIAL');
            assertEq('partial leave engine rejects navigation', partial, false);
            assert('partial leave engine is not asked to commit', engineCalled === false);
            assertEq('partial leave engine keeps the route', h.ws.snapshot().tabs[0].route, '#/works/W-ENGINE');

            delete globalThis.prksTabLeave;
            const seam = makeHarness({ hash: '#/folders' });
            const seamNav = await seam.ws.navigate('#/works/W-SEAM');
            assert('injected canLeave still approves without the engine', seamNav !== false);
            assertEq('injected canLeave applies the route', seam.ws.snapshot().tabs[0].route, '#/works/W-SEAM');
        } finally {
            globalThis.prksTabLeave = savedEngine;
            if (savedGet) globalThis.prksGetTabContext = savedGet;
            else delete globalThis.prksGetTabContext;
        }
    }

    {
        // A route replaced during PRKS's own refresh renders as a refresh, never as an open.
        const refresh = makeHarness({ hash: '#/works/W-OLD' });
        await refresh.ws.navigate('#/works/W-NEW', { replace: true, internalRefresh: true });
        const last = refresh.renders[refresh.renders.length - 1] || {};
        assertEq('internal refresh reaches the render', last.internalRefresh, true);
        assertEq('internal refresh replaces the route', refresh.ws.snapshot().tabs[0].route, '#/works/W-NEW');
        await refresh.ws.navigate('#/works/W-OTHER');
        const opened = refresh.renders[refresh.renders.length - 1] || {};
        assertEq('an ordinary navigation is not a refresh', opened.internalRefresh, false);
    }

    {
        // A renamed record names every tab that shows it; other tabs keep their titles.
        const renamed = makeHarness({ hash: '#/projects/RP-1' });
        await renamed.ws.navigate('#/projects/RP-1');
        await renamed.ws.navigate('#/projects/RP-1', { target: 'new-tab', activate: false });
        await renamed.ws.navigate('#/projects/RP-2', { target: 'new-tab', activate: false });
        await renamed.ws.navigate('#/projects', { target: 'new-tab', activate: false });
        renamed.ws.snapshot().tabs.forEach(function (tab) {
            if (tab.route === '#/projects') {
                renamed.ws.setResolvedTitleForTab(tab.id, tab.route, nav.prksRouteTitle(tab.route), null, true);
            } else {
                renamed.ws.setResolvedTitleForTab(tab.id, tab.route, 'Before', null, false);
            }
        });
        assertEq('a rename reports a change', renamed.ws.retitleRecord('#/projects/RP-1', 'After'), true);
        const titles = renamed.ws.snapshot().tabs.map(function (tab) { return tab.route + '=' + tab.title; });
        assertEq('tabs on the renamed record take the title', titles.filter(function (t) {
            return t === '#/projects/RP-1=After';
        }).length, 2);
        assert('another record keeps its title', titles.indexOf('#/projects/RP-2=Before') !== -1);
        assert('a built-in title is not a record title',
            titles.indexOf('#/projects=' + nav.prksRouteTitle('#/projects')) !== -1);
        assertEq('the same title changes nothing', renamed.ws.retitleRecord('#/projects/RP-1', 'After'), false);
        assertEq('an empty title changes nothing', renamed.ws.retitleRecord('#/projects/RP-1', ''), false);
    }

    {
        // A tab opened in the background shows its loading title until a read names its record.
        const parked = makeHarness({ hash: '#/projects' });
        await parked.ws.navigate('#/projects');
        await parked.ws.navigate('#/projects/RP-1', { target: 'new-tab', activate: false });
        const tabOf = function () {
            return parked.ws.snapshot().tabs.filter(function (tab) { return tab.route === '#/projects/RP-1'; })[0];
        };
        assertEq('a background tab starts on its loading title', tabOf().titleBuiltIn, 'loading');
        assertEq('a read names a tab that still loads', parked.ws.retitleRecord('#/projects/RP-1', 'Named'), true);
        assertEq('the loading tab takes the record title', tabOf().title, 'Named');
        assertEq('the title is a record title now', tabOf().titleBuiltIn, null);
    }

    {
        // Built-in tab titles and Back labels follow the language; record titles stay.
        const i18n = globalThis.prksI18n;
        const first = makeHarness({ hash: '#/folders' });
        await first.ws.navigate('#/folders');
        await first.ws.navigate('#/tags', { target: 'new-tab', activate: false });
        await first.ws.navigate('#/works/WA', { target: 'new-tab', activate: false });
        const snap0 = first.ws.snapshot();
        const byRoute = function (snap, route) {
            return snap.tabs.find(function (t) { return t.route === route; });
        };
        first.ws.setResolvedTitleForTab(byRoute(snap0, '#/folders').id, '#/folders', nav.prksRouteTitle('#/folders'), null, true);
        first.ws.setResolvedTitleForTab(byRoute(snap0, '#/works/WA').id, '#/works/WA', 'A Work', null, false);
        i18n.setPreference('en-XA');
        try {
            first.ws.retitleBuiltIn();
            const pseudo = first.ws.snapshot();
            assert('built-in tab title follows the language', byRoute(pseudo, '#/folders').title.indexOf('\u27e6') === 0);
            assert('background built-in tab title follows the language', byRoute(pseudo, '#/tags').title.indexOf('\u27e6') === 0);
            assertEq('record tab title stays', byRoute(pseudo, '#/works/WA').title, 'A Work');
            const stored = persist.prksSerializeWorkspaceSnapshot(pseudo);
            const storedTags = stored.tabs.find(function (t) { return t.route === '#/tags'; });
            assertEq('built-in tab title is stored as none', storedTags.title, undefined);
            assertEq('record tab title is stored', stored.tabs.find(function (t) { return t.route === '#/works/WA'; }).title, 'A Work');
            i18n.setPreference('en');
            const restored = createPrksWorkspaceTabs({
                parseRoute: nav.prksParseRoute,
                routeLoadingTitle: nav.prksRouteLoadingTitle,
                routeTitle: nav.prksRouteTitle,
                routeTabIcon: nav.prksRouteTabIcon,
                historyAdapter: makeHistory('#/folders'),
                loadSnapshot: function () { return jsonClone(stored); },
            });
            restored.bootstrap('#/folders');
            assertEq('restored built-in tab title is in the language then active', byRoute(restored.snapshot(), '#/tags').title, nav.prksRouteLoadingTitle('#/tags'));
            assertEq('restored record tab title stays', byRoute(restored.snapshot(), '#/works/WA').title, 'A Work');

            const ctx = { navigation: { origins: new Map() } };
            nav.prksRememberOrigin(nav.prksParseRoute('#/works/WB'), nav.prksParseRoute('#/tags'), ctx);
            i18n.setPreference('en-XA');
            const back = nav.prksResolveBackTarget(ctx, nav.prksParseRoute('#/works/WB'));
            assert('remembered Back label follows the language', String(back.label).indexOf('\u27e6') === 0, JSON.stringify(back));
        } finally {
            i18n.setPreference('en');
        }
    }

    {
        // A layout saved while tab titles were English text: built-in labels of static routes follow the language.
        const i18n = globalThis.prksI18n;
        const old = createPrksWorkspaceTabs({ historyAdapter: makeHistory('#/folders') });
        old.bootstrap('#/folders');
        await old.navigate('#/tags', { target: 'new-tab', activate: false });
        await old.navigate('#/people/groups', { target: 'new-tab', activate: false });
        await old.navigate('#/concepts', { target: 'new-tab', activate: false });
        await old.navigate('#/works/WA', { target: 'new-tab', activate: false });
        await old.navigate('#/types/article', { target: 'new-tab', activate: false });
        await old.navigate('#/people/P1', { target: 'new-tab', activate: false });
        const stored = persist.prksSerializeWorkspaceSnapshot(old.snapshot());
        const englishTitles = {
            '#/folders': 'Folders',
            '#/tags': 'Tags',
            '#/people/groups': 'People Groups',
            '#/concepts': 'Not found',
            '#/works/WA': 'Tags',
            '#/types/article': 'File Type',
            '#/people/P1': 'File Type',
        };
        stored.tabs.forEach(function (tab) { tab.title = englishTitles[tab.route]; });
        const byRoute = function (snap, route) {
            return snap.tabs.find(function (t) { return t.route === route; });
        };
        i18n.setPreference('en-XA');
        try {
            const restored = createPrksWorkspaceTabs({
                parseRoute: nav.prksParseRoute,
                routeLoadingTitle: nav.prksRouteLoadingTitle,
                routeTitle: nav.prksRouteTitle,
                defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
                routeTabIcon: nav.prksRouteTabIcon,
                historyAdapter: makeHistory('#/folders'),
                loadSnapshot: function () { return jsonClone(stored); },
            });
            restored.bootstrap('#/folders');
            const snap = restored.snapshot();
            assertEq('older layout: route label follows the language', byRoute(snap, '#/tags').title, nav.prksRouteTitle('#/tags'));
            assert('older layout: route label is in the active language', byRoute(snap, '#/tags').title.indexOf('⟦') === 0);
            assertEq('older layout: loading label follows the language', byRoute(snap, '#/people/groups').title, nav.prksRouteLoadingTitle('#/people/groups'));
            assertEq('older layout: an error label stays', byRoute(snap, '#/concepts').title, 'Not found');
            assertEq('older layout: a Work named like a route keeps its title', byRoute(snap, '#/works/WA').title, 'Tags');
            assert('older layout: the File Type label follows the language', byRoute(snap, '#/types/article').title.indexOf('\u27e6') === 0);
            assertEq('older layout: a Person named "File Type" keeps its title', byRoute(snap, '#/people/P1').title, 'File Type');
            const saved = persist.prksSerializeWorkspaceSnapshot(snap);
            assertEq('older layout: a recognized label is stored in English', byRoute(saved, '#/tags').title, 'Tags');
            assertEq('older layout: a recognized label is stored with its kind', byRoute(saved, '#/tags').titleKind, 'route');
            assertEq('older layout: the Work title is stored', byRoute(saved, '#/works/WA').title, 'Tags');
            assertEq('older layout: the File Type label is stored in English', byRoute(saved, '#/types/article').title, 'File Type');
            assertEq('older layout: the Person title has no kind', byRoute(saved, '#/people/P1').titleKind, undefined);
            assertEq('older layout: the Person title is stored', byRoute(saved, '#/people/P1').title, 'File Type');
            i18n.setPreference('en');
            restored.retitleBuiltIn();
            assertEq('older layout: recognized label repaints in English', byRoute(restored.snapshot(), '#/tags').title, 'Tags');
        } finally {
            i18n.setPreference('en');
        }
    }

    {
        // A parked tab that had resolved its route title restores that title, not the loading label.
        const parked = makeHarness({ hash: '#/people/groups' });
        await parked.ws.navigate('#/people/groups');
        const groups = parked.ws.snapshot().tabs[0];
        parked.ws.setResolvedTitleForTab(groups.id, '#/people/groups', nav.prksRouteTitle('#/people/groups'), null, true);
        await parked.ws.navigate('#/folders', { target: 'new-tab' });
        const stored = persist.prksSerializeWorkspaceSnapshot(parked.ws.snapshot());
        const storedGroups = stored.tabs.find(function (t) { return t.route === '#/people/groups'; });
        assertEq('a resolved built-in title is stored as its kind', storedGroups.titleKind, 'route');
        assertEq('a resolved built-in title is stored in English', storedGroups.title, 'Groups');
        const restored = createPrksWorkspaceTabs({
            parseRoute: nav.prksParseRoute,
            routeLoadingTitle: nav.prksRouteLoadingTitle,
            routeTitle: nav.prksRouteTitle,
            defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
            routeTabIcon: nav.prksRouteTabIcon,
            historyAdapter: makeHistory('#/folders'),
            loadSnapshot: function () { return jsonClone(stored); },
        });
        restored.bootstrap('#/folders');
        const back = restored.snapshot().tabs.find(function (t) { return t.route === '#/people/groups'; });
        assertEq('a parked resolved tab restores its route title', back.title, 'Groups');
        assertEq('a parked resolved tab keeps its kind', back.titleBuiltIn, 'route');
    }

    {
        const asked = [];
        let late;
        const newer = makeHarness({ hash: '#/works/WA', recordTitle: () => new Promise(resolve => { late = resolve; }) });
        await newer.ws.navigate('#/people/P1', { target: 'new-tab', activate: false });
        const personTab = newer.ws.snapshot().tabs[1].id;
        newer.ws.setResolvedTitleForTab(personTab, '#/people/P1', 'Ada Lovelace', null);
        late('Ada');
        await new Promise(resolve => setTimeout(resolve, 0));
        assertEq('a late read does not replace a newer name', newer.ws.snapshot().tabs[1].title, 'Ada Lovelace');

        const named = makeHarness({
            hash: '#/works/WA',
            recordTitle: route => { asked.push(route); return Promise.resolve(route === '#/people/P1' ? 'Ada' : ''); },
        });
        await named.ws.navigate('#/people/P1', { target: 'new-tab', activate: false });
        await named.ws.navigate('#/works/WB', { target: 'new-tab', activate: false });
        await Promise.resolve();
        const titles = named.ws.snapshot().tabs.map(t => t.title);
        assertEq('a background tab asks for its record', asked.join(), '#/people/P1,#/works/WB');
        assertEq('a background tab gets the name of its record', titles[1], 'Ada');
        assertEq('a record without a name keeps the general title', titles[2], nav.prksRouteLoadingTitle('#/works/WB'));

        const narrow = makeHarness({ hash: '#/works/WA', recordTitle: () => Promise.resolve('Book C') });
        await narrow.ws.setNarrowFallback(true);
        await narrow.ws.navigate('#/works/WC', { target: 'tile' });
        await Promise.resolve();
        assertEq('a refused split names its parked tab', narrow.ws.snapshot().tabs[1].title, 'Book C');
    }

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}

run().catch(function (err) {
    console.error(err);
    process.exit(1);
});
