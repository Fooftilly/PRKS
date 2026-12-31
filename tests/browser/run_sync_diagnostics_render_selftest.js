'use strict';

/* Settings -> Diagnostics renders once per refresh: overlapping renders must not list a change twice. */

const path = require('path');

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : ' got=' + JSON.stringify(actual) + ' want=' + JSON.stringify(expected)));
}

function node(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), children: [], parentElement: null, dataset: {}, textContent: '',
        append() { for (const child of arguments) el.appendChild(child); },
        appendChild(child) {
            if (child && typeof child === 'object') child.parentElement = el;
            el.children.push(child);
            return child;
        },
        replaceChildren() { el.children = []; },
        after(other) {
            const parent = el.parentElement;
            other.parentElement = parent;
            parent.children.splice(parent.children.indexOf(el) + 1, 0, other);
        },
        querySelector(selector) {
            if (selector !== '[data-sync-diagnostics]') throw new Error('unexpected selector ' + selector);
            return el.children.find((child) => child && child.dataset && 'syncDiagnostics' in child.dataset) || null;
        },
        contains() { return false; },
        querySelectorAll(selector) {
            return el.children.filter(child => typeof child !== 'string')
                .flatMap(child => (child.tagName === selector.toUpperCase() ? [child] : []).concat(child.querySelectorAll(selector)));
        },
        setAttribute(name, value) { el[name] = value; },
        remove() {},
    };
    return el;
}

global.window = global;
global.document = {
    createElement: node,
    createTextNode: (text) => String(text),
    querySelectorAll: () => [],
    addEventListener() {},
};
global.prksI18n = { t: (key) => key };

const reads = [];
let restoredReads = null;
global.prksSync = {
    store: {
        listOperations: () => new Promise((resolve) => reads.push(resolve)),
        listRestored: () => (restoredReads ? new Promise((resolve) => restoredReads.push(resolve)) : Promise.resolve([])),
    },
};

require(path.join(__dirname, '../../frontend/js/sync-diagnostics.js'));

const op = {
    op_id: 'op-1', operation: 'SET_WORK_PRIVATE_NOTE', entity_type: 'work', entity_id: 'W-1', status: 'conflict',
    payload: { text: 'kept words' }, server_result: { code: 'WORK_MERGED', target_work_id: 'W-2' },
};

async function main() {
    const panel = node('div');
    const host = node('div');
    panel.appendChild(host);
    const first = global.prksRenderSyncDiagnostics(host);
    const second = global.prksRenderSyncDiagnostics(host);
    reads[1]([op]);
    await second;
    reads[0]([op]);
    await first;
    const section = panel.querySelector('[data-sync-diagnostics]');
    const rows = section.children.filter((child) => child && child.dataset && child.dataset.prksRole === 'merged-change');
    check('an older render that ends last adds no second row', rows.length, 1);

    const refresh = global.prksRenderSyncDiagnostics(host);
    check('the listed changes stay while a refresh reads the queue', section.children.length, 1);
    reads.pop()([op]);
    await refresh;
    check('a refresh lists each change once', section.children.length, 1);

    restoredReads = [];
    const restored = { op_id: 'op-r', operation: 'SET_WORK_PRIVATE_NOTE', entity_type: 'work', entity_id: 'W-3', payload: { text: 'old' } };
    const older = global.prksRenderSyncDiagnostics(host);
    reads[2]([]);
    await new Promise((resolve) => setImmediate(resolve));
    const newer = global.prksRenderSyncDiagnostics(host);
    reads[3]([]);
    await new Promise((resolve) => setImmediate(resolve));
    restoredReads[1]([restored]);
    await newer;
    restoredReads[0]([restored]);
    await older;
    const headings = section.children.filter((child) => child && child.dataset && child.dataset.prksRole === 'restored-changes-heading');
    check('an older render adds no second list of restored changes', headings.length, 1);
    restoredReads = null;
    async function render(items) {
        const pending = global.prksRenderSyncDiagnostics(host);
        reads.at(-1)(items);
        await pending;
    }
    const field = {
        ...op, op_id: 'op-field', operation: 'SET_WORK_METADATA_FIELD', payload: { field: 'journal', value: 'The local journal' },
        server_result: { code: 'REVISION_CONFLICT', current_revision: 4, current_value: 'The server journal' },
    };
    const descendants = el => typeof el === 'string' ? [] : [el, ...el.children.flatMap(descendants)];
    const buttons = () => descendants(section).filter(el => el.tagName === 'BUTTON');
    const decisions = () => buttons().filter(el => el.textContent !== 'sync.copyText');
    global.prksPins = { unsentText: () => ['Pin to the sidebar: Harbour'] };
    await render([]);
    check('a waiting pin is listed', section.children.map(el => el.textContent), ['Pin to the sidebar: Harbour']);
    delete global.prksPins;
    await render([{
        ...field, payload: { field: 'doi', value: '10.1/a.014' },
        server_result: { ...field.server_result, current_value: '10.1/a.041' },
    }]);
    check('only the changed identifier segment is marked', descendants(section)
        .filter(el => el.className === 'prks-sync-side__difference').map(el => el.textContent), ['014', '041']);
    await render([{ ...op, status: 'syncing' }, field]);
    check('review comes before syncing rows', section.children[0].dataset.prksRole, 'field-conflict');
    check('only the different words are marked', descendants(section)
        .filter(el => el.className === 'prks-sync-side__difference').map(el => el.textContent), ['local', 'server']);
    check('each full value has its own decision, and the syncing row its copy', buttons().map(el => el.textContent),
        ['sync.review.apply', 'sync.copyText', 'sync.review.keep', 'sync.copyText']);
    const choices = [];
    global.prksSync.resolveConflict = async (item, choice) => { choices.push(choice); throw new Error('refused'); };
    global.prksConfirmDestructive = async () => false;
    await decisions()[0].onclick();
    check('cancel keeps the queue untouched', choices, []);
    global.prksConfirmDestructive = async () => true;
    await decisions()[0].onclick();
    await decisions()[1].onclick();
    check('the queue owner receives the intended choice', choices, ['apply', 'discard']);
    check('failed resolution leaves both decisions usable', decisions().slice(0, 2).every(el => el.disabled === false), true);

    const stale = decisions()[0];
    const preview = { ...field, server_result: { code: 'REVISION_CONFLICT', current_revision: 3, current_preview: 'The' } };
    await render([preview, { ...field, payload: { field: 'journal', value: 'x'.repeat(121) } },
        { ...field, server_result: { ...field.server_result, current_revision: undefined } }]);
    check('partial or unversioned comparisons cannot overwrite', buttons().map(el => el.textContent),
        ['sync.copyText', 'sync.discardLocal', 'sync.copyText', 'sync.discardLocal', 'sync.copyText', 'sync.discardLocal']);
    await stale.onclick();
    check('a replaced review cannot resolve', choices.length, 2);
    // Every unsent change can be copied out in full before a removal deletes it.
    const copied = [];
    global.prksCopyTextToClipboard = async (text) => { copied.push(text); };
    global.prksOfflineRuntimeState = () => 'online';
    const note = 'LONGSTART ' + 'lorem ipsum '.repeat(450);
    await render([
        { op_id: 'op-n', operation: 'SET_WORK_RESEARCH_NOTE', entity_type: 'work', entity_id: 'W-5', status: 'pending', payload: { text: note } },
        { op_id: 'op-p', operation: 'CREATE_POSITION', entity_type: 'position', entity_id: 'P-1', status: 'syncing', payload: { name: 'Offline position', description: 'Its whole description' } },
    ]);
    check('a pending and a syncing change each offer a copy', buttons().map(el => el.textContent), ['sync.copyText', 'sync.copyText']);
    await buttons()[0].onclick();
    await buttons()[1].onclick();
    check('a pending note longer than the preview copies in full', copied[0], note);
    check('a create copies its whole payload', copied[1].includes('Its whole description'), true);
    let finishCopy;
    global.prksCopyTextToClipboard = () => new Promise(resolve => { finishCopy = resolve; });
    const drawnAgain = { ...op, op_id: 'op-again' };
    await render([drawnAgain]);
    const copying = buttons()[0].onclick();
    await render([drawnAgain]);
    finishCopy();
    await copying;
    check('a row drawn again during the copy tells of it', buttons()[0].textContent, 'common.status.copied');
    await render([drawnAgain]);
    check('and a row drawn again later', buttons()[0].textContent, 'common.status.copied');
    global.prksCopyTextToClipboard = () => new Promise((_resolve, reject) => { finishCopy = reject; });
    const late = buttons()[0].onclick();
    await render([]);
    finishCopy(new Error('no clipboard'));
    await late;
    await render([drawnAgain]);
    check('a change that left the list is forgotten, also when its copy ends later', buttons()[0].textContent, 'sync.copyText');
    global.prksCopyTextToClipboard = async (text) => { copied.push(text); };
    await render([field]);
    const fieldCopy = buttons().find(el => el.textContent === 'sync.copyText');
    if (fieldCopy) await fieldCopy.onclick();
    check('a compared field copies the device value', copied[2], 'The local journal');
    await render([op]);
    check('a merged record offers recovery only', buttons().map(el => el.textContent), ['sync.copyText', 'sync.discardLocal']);
    let retired = false;
    global.prksBrowserScope = { isRetired: () => retired };
    global.prksConfirmDestructive = async () => { retired = true; return true; };
    await buttons()[1].onclick();
    check('sign out during confirmation blocks discard', choices.length, 2);
    retired = false;
    let tell = null;
    global.prksBrowserScope = { isRetired: () => retired, subscribe: (listener) => { tell = listener; } };
    const noElements = global.document.querySelectorAll;
    global.document.querySelectorAll = (selector) => (selector === '[data-sync-diagnostics]' ? [section] : []);
    await render([op]);
    const during = global.prksRenderSyncDiagnostics(host);
    retired = true;
    tell({ type: 'retired' });
    const left = section.children.length;
    reads.at(-1)([op]);
    await during;
    check('a sign out during a refresh removes the rows, and the refresh adds none', [left, section.children.length], [0, 0]);
    section.appendChild(node('p'));
    void global.prksRenderSyncDiagnostics(host);
    check('a refresh after a sign out removes the rows at once', section.children.length, 0);
    global.document.querySelectorAll = noElements;

    const { loadFrontendFunctions } = require('./lib/top_level_function');
    loadFrontendFunctions('js/app.js', ['prksLoadOfflineCacheStatus']);
    global.prksOfflineStatusRequest = 0;
    global.prksCheckIndexedDB = async () => {};
    global.__prksMissingBrowserFeatures = new Set();
    global.document.getElementById = () => host;
    global.prksI18n = { t: (key, params) => key + (params.total ?? params.items) };
    global.prksOfflineDiagnostics = async () => ({ available: true, entityCount: 2 });
    const summaries = [];
    global.prksSyncDiagnostics = () => new Promise(resolve => summaries.push(resolve));
    let lists = 0;
    global.prksRenderSyncDiagnostics = () => { lists++; };
    const oldLoad = global.prksLoadOfflineCacheStatus();
    await new Promise(resolve => setImmediate(resolve));
    const newLoad = global.prksLoadOfflineCacheStatus();
    await new Promise(resolve => setImmediate(resolve));
    summaries[1]({ pendingTotal: 1, byStatus: {} });
    await newLoad;
    const latest = host.textContent;
    summaries[0]({ pendingTotal: 7, byStatus: {} });
    await oldLoad;
    check('the older summary cannot append stale counts', host.textContent, latest);
    check('only the latest summary triggers a list read', lists, 1);
    global.prksI18n = { t: key => key };
    global.prksSyncDiagnostics = async () => ({ pendingTotal: 1, byStatus: {} });
    for (const [name, diagnostics] of [
        ['an unavailable cache', async () => ({ available: false })],
        ['a failed cache read', async () => { throw new Error('read failed'); }],
    ]) {
        global.prksOfflineDiagnostics = diagnostics;
        const before = lists;
        await global.prksLoadOfflineCacheStatus();
        check(name + ' still lists the unsynced changes', [lists - before, host.textContent.endsWith('settings.offlineCache.unsynchronized')], [1, true]);
    }
    global.__prksMissingBrowserFeatures = new Set(['indexeddb', 'service-worker']);
    const listsBefore = lists;
    await global.prksLoadOfflineCacheStatus();
    check('a browser without IndexedDB shows the top bar sentences only',
        [host.textContent, lists - listsBefore],
        ['shell.ribbon.noIndexedDBDetail shell.ribbon.noServiceWorkerDetail', 0]);
    global.__prksMissingBrowserFeatures = new Set(['secure-context']);
    global.prksOfflineDiagnostics = async () => ({ available: true, entityCount: 2 });
    global.prksSyncDiagnostics = async () => ({ pendingTotal: 0, byStatus: {} });
    await global.prksLoadOfflineCacheStatus();
    check('Diagnostics says that the page is not secure', host.textContent.includes(' shell.ribbon.notSecureDetail'), true);
    global.__prksMissingBrowserFeatures = new Set();
    section.appendChild(node('p'));
    global.prksSyncDiagnostics = async () => { throw new Error('read failed'); };
    await global.prksLoadOfflineCacheStatus();
    check('a failed queue read removes the old review', section.children.length, 0);
    check('a failed queue read is not shown as nothing waiting', host.textContent.endsWith('settings.offlineCache.unsynchronizedFailed'), true);
    global.prksSync.store.listOperations = async () => [
        { op_id: 'n1', operation: 'SET_WORK_RESEARCH_NOTE', entity_type: 'work', entity_id: 'w', status: 'pending', payload: { text: 'Older body' } },
    ];
    global.prksSync.store.listRestored = async () => [
        { op_id: 'n0', operation: 'SET_WORK_PRIVATE_NOTE', entity_type: 'work', entity_id: 'w', status: 'pending', payload: { text: 'From before the restore' } },
    ];
    global.prksUnsavedResearchNotes = () => ['Older body', 'Older body and newer text'];
    global.prksUnsavedReminders = () => ['Older body and newer text', 'Reminder of a page left'];
    const bodies = {
        d1: 'Reminder of a page left',
        d2: 'Note of an earlier page',
        d3: JSON.stringify({ changes: { note: 'Text of a removed link', summary: '' }, fields: [
            { label: 'Note', value: 'Text of a removed link' }, { label: 'Summary', value: 'No text' }] }),
        d4: 'Discarded',
    };
    const flushed = [];
    global.prksEditorRecovery = { runtime: () => ({
        start: async () => undefined,
        writers: { writers: () => [{ flush: async () => { flushed.push(1); } }] },
        store: {
            listAll: async () => Object.keys(bodies).map(draftId => ({
                draftId, kind: draftId === 'd3' ? 'project-record' : 'work-private-note', status: draftId === 'd4' ? 'discarded' : 'active',
            })),
            getBody: async draftId => ({ draftId, body: bodies[draftId] }),
        },
    }) };
    check('the copied text has kept changes, queued ones, newer note bodies and drafts of any page, each once',
        (await global.prksUnsentText()).split('\n\n').map((part) => part.split('\n').pop()),
        ['From before the restore', 'Older body', 'Older body and newer text', 'Reminder of a page left',
            'Note of an earlier page', 'Text of a removed link']);
    check('the last typed text is stored before the drafts are read', flushed.length, 1);
    global.prksPins = { unsentText: () => ['Pin to the sidebar: Harbour'] };
    check('a waiting pin is in the copied text', (await global.prksUnsentText()).split('\n\n').includes('Pin to the sidebar: Harbour'), true);
    delete global.prksPins;
    global.prksEditorRecovery = { runtime: () => { throw new Error('no storage'); } };
    check('a browser without recovery storage still copies the rest',
        (await global.prksUnsentText()).includes('Reminder of a page left'), true);
    console.log((failed ? 'FAILED ' : 'OK ') + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
