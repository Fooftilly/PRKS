#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { installMiniDocument } = require('./mini_document');

const rootDir = path.resolve(__dirname, '../..');

/* The unit gate runs this file with Node and does not install frontend-app
 * dependencies. A small document is enough for the role-modal path. */
installMiniDocument([
    '<div id="modal-backdrop" class="hidden"></div>',
    '<div id="role-modal" class="modal hidden">',
    '<input id="role-person-search" />',
    '<input id="role-person-id" />',
    '<input id="role-work-search" />',
    '<input id="role-work-id" />',
    '<input id="role-type" value="Author" />',
    '</div>',
    '<div id="panel-content"></div>',
    '<button id="credit-btn" type="button"></button>',
    '<button id="unlink-btn" type="button"></button>',
    '<input id="meta-role-person-id" /><input id="meta-role-type" />',
    '<div id="main-host"></div><div id="side-host"></div>',
].join(''));

const writes = [];
global.prksSync = {
    subscribe: function () { return function () {}; },
    changed: function () {},
    store: {
        listOperations: async function () { return []; },
        saveWorkPersonRole: async function () {
            writes.push(Array.prototype.slice.call(arguments));
        },
    },
};
global.prksWorkFieldUtf8Bytes = function (value) {
    return Buffer.byteLength(String(value || ''), 'utf8');
};
global.prksOfflineRuntimeSubscribe = function () { return function () {}; };
global.prksOfflineRuntimeState = function () { return 'online'; };
global.prksPendingWorkCreates = function () { return []; };

let readGate = null;
let readStarted = 0;
global.prksOfflineReadEntity = async function (kind, id) {
    readStarted += 1;
    if (readGate) await readGate;
    if (kind === 'work-people-state') {
        return { source: 'cache', value: { work_id: id, scopes: [] } };
    }
    return { source: 'cache', value: { id: id, roles: [] } };
};

let focusedId = 'main';
global.prksWorkspaceSnapshot = function () {
    return { focusedTabId: focusedId, mainTabId: 'main' };
};

require(path.join(rootDir, 'frontend/js/i18n.js'));
global.prksOwnerResource = require(path.join(rootDir, 'frontend/js/owner-resource.js'));
require(path.join(rootDir, 'frontend/js/tab-context.js'));
require(path.join(rootDir, 'frontend/js/name-order.js'));
require(path.join(rootDir, 'frontend/js/work-role-state.js'));
require('../../frontend/js/work-notes-state.js');
(0, eval)(fs.readFileSync(path.join(rootDir, 'frontend/js/ui.js'), 'utf8'));
require(path.join(rootDir, 'frontend/js/work-role-editor.js'));

global.prksAlertDialog = async function () {};
global.prksAlertMessage = async function () {};
global.updatePanelContent = function () {};
global.prksPromptTextDialog = async function () { return null; };
global.prksConfirmDestructive = async function () { return false; };

let passed = 0;
let failed = 0;
function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? ' ' + detail : ''));
}
function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : (detail || ''));
}

function focus(tabId) { focusedId = tabId; }
function panel() { return document.getElementById('panel-content'); }
function ownPanel(ctx) {
    const node = panel();
    node.dataset.prksOwnerTabId = String(ctx.tabId);
    node.dataset.prksOwnerGeneration = String(ctx.generation);
}
function showWork(ctx, workId, roles) {
    const work = {
        id: workId,
        title: workId,
        roles: roles || [],
    };
    ctx.setEntity('work', work);
    const route = { name: 'work', params: { workId: workId } };
    ctx.route = route;
    ctx.lastResolvedRoute = route;
    return work;
}
function fillRole(personId, workId) {
    document.getElementById('role-person-id').value = personId;
    document.getElementById('role-work-id').value = workId;
    document.getElementById('role-type').value = 'Author';
}
/* Create Link is the Vue form's (#1036). Its outcome rules (messages, busy,
 * close) live in role-link/save.ts and are covered by Vitest. This gate
 * checks the classic half against the real tab contexts and durable save:
 * what prksLinkPersonFromRoleModal writes, the code it returns, and whether
 * that result may settle the opening. A result that may settle is settled
 * here, as the form would, so mode and close stay observable. */
async function saveClick() {
    const result = await prksLinkPersonFromRoleModal({
        person_id: document.getElementById('role-person-id').value,
        work_id: document.getElementById('role-work-id').value,
        role_type: document.getElementById('role-type').value,
        credit_name: '',
    });
    const settles = typeof result.maySettle === 'function' && result.maySettle() === true;
    if (result.code === 'saved' && settles) {
        closeModals();
        if (result.settle) result.settle();
    }
    return Object.assign({ settles: settles }, result);
}
async function until(pred) {
    for (let i = 0; i < 30; i += 1) {
        if (pred()) return;
        await new Promise(function (resolve) { setTimeout(resolve, 0); });
    }
    throw new Error('timed out waiting for the role save to reach its base read');
}
function resetModal() {
    const modal = document.getElementById('role-modal');
    modal.classList.add('hidden');
    modal.dataset.prksOpenGeneration = '0';
    global.__prksRoleModalOrigin = null;
}

async function openedOnAThenOwnerChangesBeforeSave() {
    writes.length = 0;
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
    showWork(main, 'work-b');
    ownPanel(main);
    await saveClick();
    assert('role modal opened on A does not write after the owner changes', writes.length === 0,
        'writes=' + writes.length);
    prksDestroyAllTabContexts();
}

/* A read here would race the acknowledgement and could bring back the list without the new link. */
async function savedLinkShowsThePeoplePanelFromTheOpenFile() {
    writes.length = 0;
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    const result = await saveClick();
    assert('the link is saved', result.code === 'saved' && writes.length === 1, 'code=' + result.code);
    assert('the panel shows People', main.ui.workDetailsMode === 'people', 'mode=' + main.ui.workDetailsMode);
    prksDestroyAllTabContexts();
}

/* The link is fine. PRKS refused the person it names, and only this message says so. */
async function everyRoleActionNamesTheRefusedPerson() {
    const save = global.prksSync.store.saveWorkPersonRole;
    const messages = [];
    global.prksSync.store.saveWorkPersonRole = async function () {
        throw Object.assign(new Error('refused'), { prksLocalStoreCode: 'dependency_failed' });
    };
    global.prksAlertMessage = async function (message) { messages.push(String(message)); };
    global.prksPromptTextDialog = async function () { return 'Pen Name'; };
    global.prksConfirmDestructive = async function () { return true; };
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    assert('a new link to a refused person has its own code', (await saveClick()).code === 'dependency-failed');
    for (const [action, button] of [[prksEditRoleCreditOnWork, 'credit-btn'], [prksRemoveWorkRoleLink, 'unlink-btn']]) {
        const el = document.getElementById(button);
        el.setAttribute('data-work-id', 'work-a');
        el.setAttribute('data-person-id', 'person-1');
        el.setAttribute('data-role-type', 'Author');
        await action(el);
    }
    document.getElementById('meta-role-person-id').value = 'person-1';
    document.getElementById('meta-role-type').value = 'Author';
    await addRoleToWorkFromMetaEditor('work-a');
    const expected = prksI18n.t('createForms.roleLink.failure.dependencyFailed');
    assert('each role action on the file names it', messages.length === 3 && messages.every(message => message === expected),
        JSON.stringify(messages));
    global.prksSync.store.saveWorkPersonRole = save;
    global.prksAlertMessage = async function () {};
    global.prksPromptTextDialog = async function () { return null; };
    global.prksConfirmDestructive = async function () { return false; };
    prksDestroyAllTabContexts();
}

async function differentTargetChangesDuringBaseRead() {
    writes.length = 0;
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-c');
    let release;
    readStarted = 0;
    readGate = new Promise(function (resolve) { release = resolve; });
    const pending = saveClick();
    await until(function () { return readStarted >= 1; });
    main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
    showWork(main, 'work-b');
    ownPanel(main);
    release();
    readGate = null;
    const stale = await pending;
    assert('a deferred base read does not write after the opener changes', writes.length === 0,
        'writes=' + writes.length);
    assert('a stale opener returns stale, which the form never alerts',
        stale.code === 'stale' && stale.settles === false,
        'code=' + stale.code + ' settles=' + stale.settles);
    prksDestroyAllTabContexts();
}

async function focusMoveLeavesSecondaryMode() {
    writes.length = 0;
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const side = prksMountTabContext('side', document.getElementById('side-host'));
    showWork(main, 'work-a');
    showWork(side, 'work-b');
    side.ui.workDetailsMode = 'tags';
    const mainMode = main.ui.workDetailsMode;
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    let release;
    readStarted = 0;
    readGate = new Promise(function (resolve) { release = resolve; });
    const pending = saveClick();
    await until(function () { return readStarted >= 1; });
    focus('side');
    ownPanel(side);
    release();
    readGate = null;
    await pending;
    assert('a parked opener still settles the durable role write', writes.length === 1,
        'writes=' + writes.length);
    assert('Secondary workDetailsMode stays put', side.ui.workDetailsMode === 'tags',
        'mode=' + side.ui.workDetailsMode);
    assert('Main workDetailsMode stays put', main.ui.workDetailsMode === mainMode,
        'mode=' + main.ui.workDetailsMode);
    assert('the role modal stays open for the parked owner',
        !document.getElementById('role-modal').classList.contains('hidden'));
    prksDestroyAllTabContexts();
}

async function staleCreditAndUnlinkDoNotSave() {
    let durable = 0;
    const real = global.prksSaveWorkPersonRoleDurably;
    global.prksSaveWorkPersonRoleDurably = async function () {
        durable += 1;
        return real.apply(this, arguments);
    };
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    const credit = document.getElementById('credit-btn');
    credit.setAttribute('data-work-id', 'work-a');
    credit.setAttribute('data-person-id', 'person-1');
    credit.setAttribute('data-role-type', 'Author');
    credit.setAttribute('data-canonical-name', 'Jane Doe');
    credit.setAttribute('data-display-name', 'Jane');
    global.prksPromptTextDialog = async function () {
        main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
        showWork(main, 'work-b');
        ownPanel(main);
        return 'Pen Name';
    };
    await prksEditRoleCreditOnWork(credit);
    assert('a stale credit prompt does not save', durable === 0, 'calls=' + durable);

    showWork(main, 'work-a');
    ownPanel(main);
    const unlink = document.getElementById('unlink-btn');
    unlink.setAttribute('data-work-id', 'work-a');
    unlink.setAttribute('data-person-id', 'person-1');
    unlink.setAttribute('data-role-type', 'Author');
    global.prksConfirmDestructive = async function () {
        main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
        showWork(main, 'work-b');
        ownPanel(main);
        return true;
    };
    await prksRemoveWorkRoleLink(unlink);
    assert('a stale unlink confirmation does not save', durable === 0, 'calls=' + durable);
    global.prksSaveWorkPersonRoleDurably = real;
    global.prksConfirmDestructive = async function () { return false; };
    prksDestroyAllTabContexts();
}

async function personUnlinkDuringBaseReadDoesNotSave() {
    writes.length = 0;
    const messages = [];
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    main.setEntity('person', { id: 'person-1', works: [{ id: 'work-a', title: 'File A' }] });
    const route = { name: 'person', params: { personId: 'person-1' } };
    main.route = route;
    main.lastResolvedRoute = route;
    ownPanel(main);
    const unlink = document.getElementById('unlink-btn');
    unlink.setAttribute('data-work-id', 'work-a');
    unlink.setAttribute('data-person-id', 'person-1');
    unlink.setAttribute('data-role-type', 'Author');
    global.prksConfirmDestructive = async function () { return true; };
    global.prksAlertMessage = async function (message) {
        messages.push(String(message || ''));
    };
    let release;
    readStarted = 0;
    readGate = new Promise(function (resolve) { release = resolve; });
    const pending = prksRemoveWorkRoleLink(unlink);
    await until(function () { return readStarted >= 1; });
    main.beginRoute({ name: 'person', params: { personId: 'person-2' } });
    const replaced = { name: 'person', params: { personId: 'person-2' } };
    main.route = replaced;
    main.lastResolvedRoute = replaced;
    main.setEntity('person', { id: 'person-2', works: [] });
    ownPanel(main);
    release();
    readGate = null;
    await pending;
    assert('a replaced Person owner does not unlink after the base read',
        writes.length === 0 && messages.length === 0,
        'writes=' + writes.length + ' alerts=' + messages.join(' | '));
    global.prksConfirmDestructive = async function () { return false; };
    global.prksAlertMessage = async function () {};
    prksDestroyAllTabContexts();
}

async function olderRoleModalDoesNotSettleNewerOpening() {
    writes.length = 0;
    resetModal();
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    const firstGeneration = document.getElementById('role-modal').dataset.prksOpenGeneration;
    const realSave = global.prksSync.store.saveWorkPersonRole;
    let failWrites = 1;
    global.prksSync.store.saveWorkPersonRole = async function () {
        if (failWrites > 0) {
            failWrites -= 1;
            throw new Error('role save failed');
        }
        return realSave.apply(this, arguments);
    };
    let releaseFirst;
    let releaseSecond;
    readStarted = 0;
    readGate = new Promise(function (resolve) { releaseFirst = resolve; });
    const firstSave = saveClick();
    await until(function () { return readStarted >= 2; });
    readGate = new Promise(function (resolve) { releaseSecond = resolve; });
    openModal('role-modal');
    fillRole('person-1', 'work-a');
    const secondSave = saveClick();
    await until(function () { return readStarted >= 4; });
    releaseFirst();
    const first = await firstSave;
    const modal = document.getElementById('role-modal');
    assert('an older role-modal failure may not settle the newer opening',
        first.code === 'failed' && first.settles === false,
        'code=' + first.code + ' settles=' + first.settles);
    assert('an older role-modal failure does not close the newer opening',
        !modal.classList.contains('hidden') &&
        String(modal.dataset.prksOpenGeneration) !== String(firstGeneration),
        'generation=' + modal.dataset.prksOpenGeneration);
    releaseSecond();
    readGate = null;
    const second = await secondSave;
    assert('the newer opening saves and may settle',
        second.code === 'saved' && second.settles === true,
        'code=' + second.code + ' settles=' + second.settles);
    global.prksSync.store.saveWorkPersonRole = realSave;
    prksDestroyAllTabContexts();
}

async function mountedSaveRefusesReplacedOwner() {
    writes.length = 0;
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a');
    ownPanel(main);
    let release;
    main.registerResource(main.resourceTicket(), {
        kind: 'workRoleEditor',
        value: {
            workId: 'work-a',
            generation: main.generation,
            observed: { work_id: 'work-a', scopes: [] },
            preparing: new Promise(function (resolve) { release = resolve; }),
            editable: true,
            operations: [],
        },
        suspendable: false,
        dispose: function () {},
    });
    const pending = prksSaveWorkPersonRoleDurably('work-a', 'person-1', 'Author', '', null, null);
    main.beginRoute({ name: 'work', params: { workId: 'work-b' } });
    showWork(main, 'work-b');
    release();
    const replaced = await pending;
    assert('a replaced generation does not call store.saveWorkPersonRole',
        writes.length === 0 && replaced.code !== 'saved',
        'code=' + replaced.code + ' writes=' + writes.length);

    writes.length = 0;
    showWork(main, 'work-a');
    ownPanel(main);
    let releasePanel;
    main.registerResource(main.resourceTicket(), {
        kind: 'workRoleEditor',
        value: {
            workId: 'work-a',
            generation: main.generation,
            observed: { work_id: 'work-a', scopes: [] },
            preparing: new Promise(function (resolve) { releasePanel = resolve; }),
            editable: true,
            operations: [],
        },
        suspendable: false,
        dispose: function () {},
    });
    const pendingPanel = prksSaveWorkPersonRoleDurably('work-a', 'person-1', 'Author', '', null, null);
    panel().dataset.prksOwnerTabId = 'side';
    releasePanel();
    const otherPanel = await pendingPanel;
    assert('a replaced panel owner does not call store.saveWorkPersonRole',
        writes.length === 0 && otherPanel.code !== 'saved',
        'code=' + otherPanel.code + ' writes=' + writes.length);
    prksDestroyAllTabContexts();
}

function ownedReadPublishesEffectiveRoles() {
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    const side = prksMountTabContext('side', document.getElementById('side-host'));
    const workA = showWork(main, 'work-a', [{
        id: 'person-1', role_type: 'Author', credit_name: '',
        first_name: 'Ada', last_name: 'Lovelace', order_index: 0,
    }]);
    const workB = showWork(side, 'work-b', []);
    main.ui.workDetailsMode = 'view';
    side.ui.workDetailsMode = 'view';
    ownPanel(main);
    prksSetPendingWorkRoles([{
        operation: 'ADD_WORK_PERSON_ROLE',
        entity_type: 'work',
        entity_id: 'work-a',
        status: 'pending',
        payload: { person_id: 'person-2', role_type: 'Editor', credit_name: '' },
        local_context: {
            person: {
                id: 'person-2', first_name: 'Grace', last_name: 'Hopper',
                canonical_name: 'Grace Hopper',
            },
        },
    }]);
    const painted = prksRefreshOwnedWorkPanelRead(main, workA);
    const request = panel().__prksWorkPanelReadRequest;
    const ids = request && request.effectiveWork && Array.isArray(request.effectiveWork.roles)
        ? request.effectiveWork.roles.map(function (role) { return String(role.id); })
        : [];
    assert('owned refresh publishes Work A for Main',
        painted === true && request && request.workId === 'work-a' && request.ownerTabId === 'main',
        JSON.stringify(request && { workId: request.workId, ownerTabId: request.ownerTabId }));
    assert('owned refresh includes the pending role for that Work',
        ids.indexOf('person-2') !== -1, 'ids=' + ids.join(','));
    const sidePainted = prksRefreshOwnedWorkPanelRead(side, workB);
    assert('a different owner does not replace the published read',
        sidePainted === false && panel().__prksWorkPanelReadRequest === request);
    prksSetPendingWorkRoles([]);
    prksDestroyAllTabContexts();
}

async function tagsModeUpdatesClassicHost() {
    focus('main');
    const main = prksMountTabContext('main', document.getElementById('main-host'));
    showWork(main, 'work-a', [{
        id: 'person-1', role_type: 'Author', credit_name: '',
        first_name: 'Ada', last_name: 'Lovelace', order_index: 0,
    }]);
    main.ui.workDetailsMode = 'tags';
    ownPanel(main);
    const node = panel();
    node.innerHTML = '<div class="work-linked-persons-by-role">OLD</div>';
    prksMountWorkRoleEditor(main, 'work-a', { editable: false });
    let html = 'OLD';
    for (let i = 0; i < 50; i += 1) {
        const host = node.querySelector('.work-linked-persons-by-role');
        html = host ? host.innerHTML : '';
        if (html && html !== 'OLD') break;
        await new Promise(function (resolve) { setTimeout(resolve, 10); });
    }
    assert('tags mode still rewrites the classic people host',
        html !== 'OLD' && html.indexOf('Ada') !== -1, html.slice(0, 180));

    // The mode changes before the panel does, so the list of the view mode can still stand here.
    node.innerHTML = '<div class="work-linked-persons-by-role" data-prks-role="work-people-read">VUE</div>' +
        '<p data-prks-role="work-people-sync"></p>';
    prksMountWorkRoleEditor(main, 'work-a', { editable: false });
    for (let i = 0; i < 50 && !node.querySelector('p').textContent; i += 1) {
        await new Promise(function (resolve) { setTimeout(resolve, 10); });
    }
    assert('the people list that Vue wrote stays as it is',
        !!node.querySelector('p').textContent && node.querySelector('div').innerHTML === 'VUE');
    prksDestroyAllTabContexts();
}

/* An unproven role ACK's corrective read lands with no later sync event:
 * the mounted panel shows the server's roles and its base moves with them. */
async function correctedRolesRepaintMountedPanel() {
    focus('main');
    const listeners = [];
    const subscribe = prksSync.subscribe;
    const read = global.prksOfflineReadEntity;
    prksSync.subscribe = function (fn) { listeners.push(fn); return function () {}; };
    const ada = { id: 'person-1', role_type: 'Author', credit_name: '',
        first_name: 'Ada', last_name: 'Lovelace', order_index: 0 };
    try {
        const main = prksMountTabContext('main', document.getElementById('main-host'));
        showWork(main, 'work-a', [ada]);
        main.ui.workDetailsMode = 'tags';
        ownPanel(main);
        const node = panel();
        node.innerHTML = '<div class="work-linked-persons-by-role">OLD</div>';
        prksMountWorkRoleEditor(main, 'work-a', { editable: false });
        const state = main.getResource('workRoleEditor');
        await state.preparing;
        const answers = [];
        global.prksOfflineReadEntity = function (kind) {
            return new Promise(function (resolve) { answers.push({ kind: kind, resolve: resolve }); });
        };
        const ack = { work_id: 'work-a', person_id: 'person-2', role_type: 'Editor', present: true,
            credit_name: '', first_name: 'Grace', last_name: 'Hopper', server_revision: 2 };
        listeners.forEach(function (fn) {
            fn({ acknowledged: ack, operation: 'ADD_WORK_PERSON_ROLE', op: null });
        });
        const shown = function () {
            const host = node.querySelector('.work-linked-persons-by-role');
            return host ? host.innerHTML : '';
        };
        await until(function () { return shown().indexOf('Hopper') !== -1; });
        for (let i = 0; i < 30; i += 1) {
            answers.splice(0).forEach(function (answer) {
                answer.resolve(answer.kind === 'work-people-state'
                    ? { source: 'server', value: { work_id: 'work-a', scopes: [
                        { person_id: 'person-2', role_type: 'Editor', revision: 3, present: false }] } }
                    : { source: 'server', value: { id: 'work-a', title: 'work-a', roles: [ada] } });
            });
            if (shown().indexOf('Hopper') === -1) break;
            await new Promise(function (resolve) { setTimeout(resolve, 0); });
        }
        assert('a corrected role reaches the mounted panel', shown().indexOf('Hopper') === -1 &&
            shown().indexOf('Ada') !== -1, shown().slice(0, 180));
        const scope = state.observed.scopes.find(function (s) { return s.person_id === 'person-2'; });
        assert('and its base moves to the revision read with it',
            !!scope && scope.revision === 3 && scope.present === false, JSON.stringify(scope));
    } finally {
        prksSync.subscribe = subscribe;
        global.prksOfflineReadEntity = read;
        prksDestroyAllTabContexts();
    }
}

/* A tag correction queued behind an unproven role ACK must not replace the
 * role correction's read: only that read carries the relationship revisions. */
async function roleCorrectionKeepsItsReadBesideTagCorrection() {
    focus('main');
    const listeners = [];
    const subscribe = prksSync.subscribe;
    const read = global.prksOfflineReadEntity;
    prksSync.subscribe = function (fn) { listeners.push(fn); return function () {}; };
    const ada = { id: 'person-1', role_type: 'Author', credit_name: '',
        first_name: 'Ada', last_name: 'Lovelace', order_index: 0 };
    try {
        const main = prksMountTabContext('main', document.getElementById('main-host'));
        showWork(main, 'work-a', [ada]);
        main.ui.workDetailsMode = 'tags';
        ownPanel(main);
        prksMountWorkRoleEditor(main, 'work-a', { editable: false });
        const state = main.getResource('workRoleEditor');
        await state.preparing;
        const answers = [];
        global.prksOfflineReadEntity = function (kind) {
            return new Promise(function (resolve) { answers.push({ kind: kind, resolve: resolve }); });
        };
        const ack = { work_id: 'work-a', person_id: 'person-2', role_type: 'Editor', present: true,
            credit_name: '', first_name: 'Grace', last_name: 'Hopper', server_revision: 2 };
        listeners.forEach(function (fn) {
            fn({ acknowledged: ack, operation: 'ADD_WORK_PERSON_ROLE', op: null });
        });
        await until(function () { return answers.length > 0; });
        require(path.join(rootDir, 'frontend/js/sync-reconcile.js')).applyOwnerAck({ ackRevision: 2, heldRevision: null, operationOrder: null }, {
            get: function () { return main.getEntity('work'); },
            set: function (value) { main.setEntity('work', value); },
            agrees: function () { return false; },
            patch: function (work) { return Object.assign({}, work, { tags: ['t'] }); },
            read: function () {
                return global.prksOfflineReadEntity('work', 'work-a');
            },
            merge: function (held, fresh) { return Object.assign({}, held, { tags: fresh.tags }); },
            correction: { scope: main, entity: 'work-a', family: 'work', part: 'tags' },
        });
        for (let i = 0; i < 40; i += 1) {
            answers.splice(0).forEach(function (answer) {
                answer.resolve(answer.kind === 'work-people-state'
                    ? { source: 'server', value: { work_id: 'work-a', scopes: [
                        { person_id: 'person-2', role_type: 'Editor', revision: 3, present: true }] } }
                    : { source: 'server', value: { id: 'work-a', title: 'work-a', tags: ['t'],
                        roles: [ada, { id: 'person-2', role_type: 'Editor', credit_name: '',
                            first_name: 'Grace', last_name: 'Hopper', order_index: 1 }] } });
            });
            await new Promise(function (resolve) { setTimeout(resolve, 0); });
        }
        const scope = state.observed.scopes.find(function (s) { return s.person_id === 'person-2'; });
        assert('a role correction beside a tag correction moves the base',
            !!scope && scope.revision === 3 && scope.present === true, JSON.stringify(scope));
    } finally {
        prksSync.subscribe = subscribe;
        global.prksOfflineReadEntity = read;
        prksDestroyAllTabContexts();
    }
}

void (async function () {
    try {
        await openedOnAThenOwnerChangesBeforeSave();
        await differentTargetChangesDuringBaseRead();
        await focusMoveLeavesSecondaryMode();
        await staleCreditAndUnlinkDoNotSave();
        await personUnlinkDuringBaseReadDoesNotSave();
        await olderRoleModalDoesNotSettleNewerOpening();
        await savedLinkShowsThePeoplePanelFromTheOpenFile();
        await everyRoleActionNamesTheRefusedPerson();
        await mountedSaveRefusesReplacedOwner();
        ownedReadPublishesEffectiveRoles();
        await tagsModeUpdatesClassicHost();
        await correctedRolesRepaintMountedPanel();
        await roleCorrectionKeepsItsReadBesideTagCorrection();
    } catch (error) {
        failed += 1;
        console.log('FAIL  runtime harness ' + (error && error.stack ? error.stack : error));
    }
    console.log(passed + ' checks passed');
    if (failed) process.exit(1);
})();
