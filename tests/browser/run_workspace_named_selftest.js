#!/usr/bin/env node
/* Named workspaces across pages of one browser profile: deterministic regressions on the shared memory backend. */
'use strict';

const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
require(path.join(rootDir, 'frontend/js/i18n.js'));
const nav = require(path.join(rootDir, 'frontend/js/navigation.js'));
require(path.join(rootDir, 'frontend/js/workspace-tree.js'));
const { createPrksWorkspaceTabs } = require(path.join(rootDir, 'frontend/js/workspace-tabs.js'));
const env = require('./lib/workspace_persistence_env.js');

const AUTOSAVE = 'prks.workspace.v1';
const ACTIVE = 'prks.workspace.active.v1';
const UNSAVED = 'prks.workspace.unsaved.v1:';
const LEGACY = 'prks.workspace.named.v1:';
const LEGACY_PENDING = 'prks.workspace.pending.v1:';

let passed = 0;
let failed = 0;

function record(name, ok, detail) {
    if (ok) passed += 1;
    else failed += 1;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : ' ' + (detail || '')));
}

function assertEq(name, got, want) {
    const ok = got === want;
    record(name, ok, ok ? '' : 'got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}

function assert(name, ok, detail) {
    record(name, !!ok, ok ? '' : detail || '');
}

function layout(title, tabId) {
    const tab = tabId || 'tab-1';
    return {
        tabs: [{ id: tab, route: '#/people', title: title }],
        mainTabId: tab,
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
}

function storedLayout(title) {
    return Object.assign({ version: 1 }, layout(title));
}

/** One browser profile: shared localStorage, database and broadcast bus. */
function profile() {
    const w = { storage: env.createStorage(), db: env.createDatabase(), bus: env.createBus(), changes: [] };
    w.open = async function (title, options) {
        const listeners = {};
        const page = env.loadPage({
            storage: w.storage,
            db: w.db,
            bus: w.bus,
            snapshot: (ctx) => ctx.live,
            now: w.now || undefined,
            trace: (ctx, event) => w.changes.push(Object.assign({ ctx: ctx }, event)),
            globals: {
                addEventListener: function (type, fn) {
                    listeners[type] = fn;
                },
            },
        });
        page.listeners = listeners;
        page.restored = page.prksLoadWorkspaceSnapshot();
        page.live = page.restored ? Object.assign({}, page.restored) : layout(title || 'blank');
        if (!(options && options.pending)) await page.prksWorkspacePersistenceReady();
        return page;
    };
    w.title = function (id) {
        const row = w.db.stores.records.get(id);
        return row && row.record && row.record.workspace ? row.record.workspace.tabs[0].title : null;
    };
    w.row = (id) => w.db.stores.records.get(id);
    w.entries = () => Object.keys(w.storage.data).filter((k) => k.indexOf(UNSAVED) === 0);
    return w;
}

/** Makes `title` the page's layout and lets the debounced autosave run; resolves with the flush result. */
function edit(page, title) {
    page.live = layout(title);
    page.prksScheduleWorkspacePersistence(page.live);
    return page.prksFlushWorkspacePersistence();
}

/** Starts an edit without waiting for its transaction. */
function editQueued(page, title) {
    const done = edit(page, title);
    done.catch(() => {});
    return done;
}

async function saved(page, name, title) {
    page.live = layout(title);
    const result = await page.prksSaveNamedWorkspace(name, page.live);
    if (!result.ok) throw new Error('save failed: ' + JSON.stringify(result));
    return result.workspace.id;
}

/** Runs queued transactions, page `first` before the others, until none is left. */
async function drain(db, first) {
    for (let i = 0; i < 200; i++) {
        await env.settle(4);
        const waiting = db.waiting();
        if (!waiting.length) return;
        await db.runNext(first && waiting.indexOf(first) >= 0 ? first : undefined);
    }
    throw new Error('transactions never drained');
}

async function linkedPair() {
    const w = profile();
    const A = await w.open('a0');
    const B = await w.open('b0');
    const id = await saved(A, 'Thesis', 'a0');
    assertEq('fixture: the autosave links A', (await edit(A, 'a1')), true);
    await env.settle();
    return { w: w, A: A, B: B, id: id };
}

async function basics() {
    const w = profile();
    const A = await w.open('a0');
    const B = await w.open('b0');
    let notices = 0;
    const stop = B.prksSubscribeNamedWorkspaces(() => {
        notices += 1;
    });
    A.live = layout('a0');
    const first = await A.prksSaveNamedWorkspace('  Thesis ', A.live);
    assert('save trims the name', first.ok && first.workspace.name === 'Thesis', JSON.stringify(first));
    assertEq('save links the saved workspace', A.prksActiveNamedWorkspaceId(), first.workspace.id);
    assertEq('an explicit save leaves the autosave alone', w.storage.getItem(AUTOSAVE), null);
    assertEq('names are unique ignoring case', (await A.prksSaveNamedWorkspace('thesis', layout('x'))).error, 'name_taken');
    assertEq('a blank name is refused', (await A.prksSaveNamedWorkspace('   ', layout('x'))).error, 'name_required');
    assertEq('an unpersistable layout is refused', (await A.prksSaveNamedWorkspace('X', { tabs: [] })).error, 'not_persistable');
    const second = await A.prksSaveNamedWorkspace('Archive', layout('b'));
    assertEq('the list is sorted by name', A.prksListNamedWorkspaces().map((s) => s.name).join(','), 'Archive,Thesis');
    await env.settle();
    assert('another page hears about saves', notices >= 2, String(notices));
    assertEq('another page lists them', B.prksListNamedWorkspaces().length, 2);
    assertEq('rename refuses a taken name', (await B.prksRenameNamedWorkspace(second.workspace.id, 'THESIS')).error, 'name_taken');
    const before = w.row(second.workspace.id);
    assert('rename', (await B.prksRenameNamedWorkspace(second.workspace.id, 'Old')).ok);
    assertEq('rename keeps the revision', w.row(second.workspace.id).rev, before.rev);
    const copy = await B.prksDuplicateNamedWorkspace(first.workspace.id, 'Copy');
    assertEq('a copy holds the source layout', copy.ok && w.title(copy.workspace.id), 'a0');
    assertEq('a copy is not linked', B.prksActiveNamedWorkspaceId(), null);
    assert('delete', (await B.prksDeleteNamedWorkspace(copy.workspace.id)).ok);
    assertEq('delete removes the record', w.row(copy.workspace.id), undefined);
    stop();

    assertEq('an edit commits', await edit(A, 'a1'), true);
    assertEq('the linked workspace takes the edit', w.title(second.workspace.id), 'a1');
    assertEq('the earlier workspace is untouched', w.title(first.workspace.id), 'a0');
    assertEq('a decided change leaves no write-ahead entry', w.entries().length, 0);
    assertEq('the autosave holds the edit', JSON.parse(w.storage.getItem(AUTOSAVE)).tabs[0].title, 'a1');
    assertEq('the link names the workspace', JSON.parse(w.storage.getItem(ACTIVE)).id, second.workspace.id);
    assertEq('the record keeps its name', w.row(second.workspace.id).record.name, 'Old');
}

/* Review finding: Archive or Delete on one page, a queued autosave of another; neither order undoes the lifecycle write. */
async function lifecycleAgainstAutosave() {
    for (const order of ['lifecycle first', 'autosave first']) {
        for (const op of ['archive', 'delete', 'archive and restore']) {
            for (const entry of ['with', 'without']) {
                const { w, A, B, id } = await linkedPair();
                const label = op + ', ' + order + ', ' + entry + ' write-ahead entry';
                w.db.auto = false;
                if (entry === 'without') A.storage.fail = (o, k) => o === 'set' && k.indexOf(UNSAVED) === 0;
                const pending = editQueued(A, 'a2');
                A.storage.fail = null;
                const lifecycle = (async () => {
                    if (op === 'delete') return B.prksDeleteNamedWorkspace(id);
                    const archived = await B.prksSetNamedWorkspaceArchived(id, true);
                    if (op === 'archive') return archived;
                    return B.prksSetNamedWorkspaceArchived(id, false);
                })();
                await drain(w.db, order === 'lifecycle first' ? B : A);
                w.db.auto = true;
                assert(label + ': the lifecycle write succeeds', (await lifecycle).ok);
                await pending;
                await env.settle();
                const row = w.row(id);
                if (op === 'delete') {
                    assertEq(label + ': the record stays deleted', row, undefined);
                } else {
                    assertEq(label + ': the archive flag stays', !!row.record.archived, op === 'archive');
                    assertEq(label + ': the archive count stays', row.record.archives, 1);
                }
                if (op !== 'delete') {
                    const held = row.record.workspace.tabs[0].title;
                    if (entry === 'with' || order === 'autosave first') assertEq(label + ': the archived value holds the change', held, 'a2');
                    else assertEq(label + ': a change made before the archive never lands after it', held, 'a1');
                }
                assertEq(label + ': the writer page unlinks', A.prksActiveNamedWorkspaceId(), null);
                assertEq(label + ': no write-ahead entry is left', w.entries().length, 0);
                assertEq(label + ': no obligation is left', w.db.stores.obligations.size, 0);
                assertEq(label + ': a later edit leaves the record alone', (await edit(A, 'a3'), w.title(id)), op === 'delete' ? null : row.record.workspace.tabs[0].title);
            }
        }
    }
}

/* A change made before its page saw another page's save never replaces that save. */
async function staleChanges() {
    {
        const { w, A, B, id } = await linkedPair();
        w.bus.auto = false;
        B.live = layout('b-update');
        assert('B updates the workspace', (await B.prksSaveNamedWorkspace('', B.live, { id: id })).ok);
        assertEq('A, unaware of the update, edits', await edit(A, 'a2'), true);
        assertEq('the update stays', w.title(id), 'b-update');
        assertEq('A stays linked', A.prksActiveNamedWorkspaceId(), id);
        assertEq('A learned the update: its next edit applies', (await edit(A, 'a3'), w.title(id)), 'a3');
        w.bus.auto = true;
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('b-update');
        assert('B updates', (await B.prksSaveNamedWorkspace('', B.live, { id: id })).ok);
        assertEq('the update is stored', w.title(id), 'b-update');
        await env.settle();
        assertEq('A heard the update first: its edit applies', (await edit(A, 'a2'), w.title(id)), 'a2');
    }
    {
        const { w, A, B, id } = await linkedPair();
        let aborts = 1;
        w.db.abort = (job) => job.page === A && job.mode === 'readwrite' && aborts-- > 0;
        assertEq('an aborted change reports failure', await edit(A, 'a2'), false);
        assertEq('the aborted change keeps its write-ahead entry', w.entries().length, 1);
        assertEq('a retried change commits', await A.prksFlushWorkspacePersistence(), true);
        assertEq('the retry wrote the change', w.title(id), 'a2');
        assertEq('the retry removed the entry', w.entries().length, 0);
        aborts = 1;
        w.bus.auto = false;
        await edit(A, 'a3');
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        assertEq('a retry after another page saved is decided', await A.prksFlushWorkspacePersistence(), true);
        assertEq('a late retry never replaces a newer save', w.title(id), 'b-update');
        assertEq('a later edit applies', (await edit(A, 'a4'), w.title(id)), 'a4');
        w.bus.auto = true;
    }
    {
        /* Both pages edit from the same revision: the first commit wins and the second is dropped. */
        const { w, A, B, id } = await linkedPair();
        assert('B opens the workspace', await B.prksSetActiveNamedWorkspace(id));
        w.db.auto = false;
        w.bus.auto = false;
        const a = editQueued(A, 'a2');
        const b = editQueued(B, 'b2');
        await drain(w.db, B);
        w.db.auto = true;
        await Promise.all([a, b]);
        assertEq('concurrent edits: the first commit stays', w.title(id), 'b2');
        const bases = w.changes.filter((c) => c.id === id && (c.ctx === A || c.ctx === B) && c.seq > 1);
        assert('concurrent edits shared a base', bases.length >= 2 && bases[bases.length - 1].base === bases[bases.length - 2].base);
        w.bus.auto = true;
    }
    {
        /* Update and Save take the layout when they start; an edit made while they run comes after them. */
        for (const kind of ['Update', 'Save as new']) {
            const { w, A, id } = await linkedPair();
            w.db.auto = false;
            A.live = layout('at-click');
            const pending = kind === 'Update' ? A.prksSaveNamedWorkspace('', A.live, { id: id }) : A.prksSaveNamedWorkspace('New', A.live);
            await env.settle(2);
            editQueued(A, 'while-saving');
            await drain(w.db);
            w.db.auto = true;
            const result = await pending;
            await A.prksFlushWorkspacePersistence();
            assertEq(kind + ': an edit made while it ran reaches the workspace', w.title(result.workspace.id), 'while-saving');
            assertEq(kind + ': the saved workspace is linked', A.prksActiveNamedWorkspaceId(), result.workspace.id);
        }
    }
    {
        /* One page's newer change supersedes its older one, even while the older one is in flight. */
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        const first = editQueued(A, 'a2');
        await env.settle(2);
        const second = editQueued(A, 'a3');
        await drain(w.db);
        w.db.auto = true;
        await Promise.all([first, second]);
        assertEq('the newest change of a page wins', w.title(id), 'a3');
        assertEq('superseded entries are removed', w.entries().length, 0);
    }
}

/* Pagehide writes the autosave, the link and the write-ahead entry; the transaction may never run. */
async function interruptedWrites() {
    {
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        A.live = layout('a2');
        A.prksScheduleWorkspacePersistence(A.live);
        A.listeners.pagehide();
        A.closePage();
        w.db.auto = true;
        assertEq('pagehide wrote the autosave', JSON.parse(w.storage.getItem(AUTOSAVE)).tabs[0].title, 'a2');
        assertEq('pagehide kept the link beside it', JSON.parse(w.storage.getItem(ACTIVE)).id, id);
        assertEq('pagehide wrote the write-ahead entry', w.entries().length, 1);
        assertEq('the closed page never committed', w.title(id), 'a1');
        const C = await w.open();
        assertEq('the next page replays the entry', w.title(id), 'a2');
        assertEq('the replayed entry is removed', w.entries().length, 0);
        assertEq('the reload links the workspace it restored', C.prksActiveNamedWorkspaceId(), id);
    }
    {
        /* A left change belongs to its own workspace, also when its replay fails and the next page opens another one. */
        const { w, A, B, id } = await linkedPair();
        const other = await saved(B, 'Other', 'o0');
        w.db.auto = false;
        A.live = layout('a2');
        A.prksScheduleWorkspacePersistence(A.live);
        A.listeners.pagehide();
        A.closePage();
        w.db.auto = true;
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        const C = await w.open();
        w.db.abort = null;
        assertEq('a replay whose transaction failed keeps its entry', w.entries().length, 1);
        assertEq('the failed replay wrote nothing', w.title(id), 'a1');
        C.live = layout('o0');
        assert('the next page opens another workspace', await C.prksSetActiveNamedWorkspace(other));
        assertEq('the other workspace never takes the left change', w.title(other), 'o0');
        const D = await w.open();
        assertEq('a later replay reaches its own workspace', w.title(id), 'a2');
        assertEq('the replayed entry is removed', w.entries().length, 0);
        assertEq('the other workspace still holds its own layout', w.title(other), 'o0');
        assert('fixture: D is ready', !!D);
    }
    {
        /* The page closes while its transaction runs: the change commits, and the entry it left is already decided. */
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a2');
        await env.settle(2);
        A.closePage(true);
        await drain(w.db);
        w.db.auto = true;
        assertEq('a transaction started before close commits', w.title(id), 'a2');
        assertEq('the closed page never removed its entry', w.entries().length, 1);
        const revision = w.row(id).rev;
        await w.open();
        assertEq('the replay finds it already applied', w.row(id).rev, revision);
        assertEq('the replay removes the entry', w.entries().length, 0);
    }
    {
        const { w, A, B, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a2');
        await env.settle(2);
        A.closePage();
        w.db.auto = true;
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        await w.open();
        assertEq('a replay older than a save is dropped', w.title(id), 'b-update');
        assertEq('a dropped replay is removed', w.entries().length, 0);
    }
    {
        const { w, A, B, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a2');
        await env.settle(2);
        A.closePage();
        w.db.auto = true;
        const copy = await B.prksDuplicateNamedWorkspace(id, 'Copy');
        assertEq('duplicate first applies what a closed page left', w.title(copy.workspace.id), 'a2');
        assertEq('the source holds it too', w.title(id), 'a2');
    }
    {
        const { w, A, B, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a2');
        await env.settle(2);
        A.closePage();
        w.db.auto = true;
        w.db.abort = (job) => job.page === B;
        assertEq('opening refuses while a left change cannot be written', await B.prksSettleNamedWorkspace(id), false);
        assertEq('archive refuses while a left change cannot be written', (await B.prksSetNamedWorkspaceArchived(id, true)).error, 'write_failed');
        assertEq('the entry stays for a later page', w.entries().length, 1);
        w.db.abort = null;
        assertEq('opening settles once the write succeeds', await B.prksSettleNamedWorkspace(id), true);
        assertEq('the left change is written', w.title(id), 'a2');
    }
    {
        /* A write-ahead entry that cannot be stored leaves only the in-memory change, which commits while the page lives. */
        const { w, A, id } = await linkedPair();
        A.storage.fail = (o, k) => o === 'set' && k.indexOf(UNSAVED) === 0;
        assertEq('a change without a write-ahead entry still commits', (await edit(A, 'a2'), w.title(id)), 'a2');
        A.storage.fail = null;
    }
    {
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        A.storage.fail = (o, k) => o === 'set' && k.indexOf(UNSAVED) === 0;
        editQueued(A, 'a-unstaged');
        await env.settle(4);
        A.storage.fail = null;
        A.listeners.pagehide();
        A.closePage();
        await drain(w.db);
        w.db.auto = true;
        assertEq('pagehide writes the entry a change could not store before', w.entries().length, 1);
        await w.open();
        assertEq('the next page applies it', w.title(id), 'a-unstaged');
    }
    {
        /* A full localStorage: nothing is stored, the change still reaches the workspace while the page lives. */
        const { w, A, id } = await linkedPair();
        A.storage.fail = (o) => o === 'set';
        assertEq('a change commits with localStorage full', (await edit(A, 'a2'), w.title(id)), 'a2');
        assertEq('the stale autosave keeps its own link', JSON.parse(w.storage.getItem(AUTOSAVE)).tabs[0].title, 'a1');
        A.storage.fail = null;
    }
}

/* A page refuses to leave its workspace while its own change keeps failing. */
async function leavingWhileOwing() {
    const { w, A, id } = await linkedPair();
    w.db.abort = (job) => job.page === A && job.mode === 'readwrite';
    await edit(A, 'a2');
    assertEq('unlink refuses while the change cannot be written', await A.prksSetActiveNamedWorkspace(null), false);
    assertEq('the link stays', A.prksActiveNamedWorkspaceId(), id);
    assertEq('archive refuses while the change cannot be written', (await A.prksSetNamedWorkspaceArchived(id, true)).error, 'write_failed');
    assertEq('saving as another workspace refuses', (await A.prksSaveNamedWorkspace('Other', layout('x'))).error, 'write_failed');
    w.db.abort = null;
    assertEq('unlink succeeds once the change is written', await A.prksSetActiveNamedWorkspace(null), true);
    assertEq('the change reached the workspace', w.title(id), 'a2');
}

async function switching() {
    {
        const { w, A, id } = await linkedPair();
        assert('a switch unlinks', await A.prksSetActiveNamedWorkspace(null));
        await edit(A, 'mid-switch');
        assertEq('an unlinked page writes no workspace', w.title(id), 'a1');
        A.live = layout('a1');
        assert('a cancelled switch relinks', await A.prksSetActiveNamedWorkspace(id, { restore: true }));
        assertEq('the relinked page is active', A.prksActiveNamedWorkspaceId(), id);
        assertEq('a restore with an unchanged layout writes nothing', w.title(id), 'a1');
    }
    {
        const { w, A, B, id } = await linkedPair();
        await A.prksSetActiveNamedWorkspace(null);
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        A.live = layout('a1');
        await A.prksSetActiveNamedWorkspace(id, { restore: true });
        await A.prksFlushWorkspacePersistence();
        assertEq('a cancelled switch never replaces a save made meanwhile', w.title(id), 'b-update');
    }
    {
        const { w, A, B, id } = await linkedPair();
        await A.prksSetActiveNamedWorkspace(null);
        await B.prksSetNamedWorkspaceArchived(id, true);
        await B.prksSetNamedWorkspaceArchived(id, false);
        assert('a cancelled switch to a re-archived workspace succeeds', await A.prksSetActiveNamedWorkspace(id, { restore: true }));
        assertEq('it does not relink an archived-and-restored workspace', A.prksActiveNamedWorkspaceId(), null);
        await edit(A, 'a9');
        assertEq('the restored workspace keeps its value', w.title(id), 'a1');
    }
    {
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a-first');
        const leaving = A.prksSetActiveNamedWorkspace(null);
        await env.settle(4);
        A.live = layout('a-late');
        A.prksScheduleWorkspacePersistence(A.live);
        await drain(w.db);
        w.db.auto = true;
        assert('the unlink succeeds', await leaving);
        assertEq('a change scheduled while the unlink flushed reaches the workspace left', w.title(id), 'a-late');
    }
    {
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        editQueued(A, 'a-first');
        const archiving = A.prksSetNamedWorkspaceArchived(id, true);
        await env.settle(4);
        A.live = layout('a-late');
        A.prksScheduleWorkspacePersistence(A.live);
        await drain(w.db);
        w.db.auto = true;
        assert('the archive succeeds', (await archiving).ok);
        assertEq('a change scheduled while the archive flushed is archived with it', w.title(id), 'a-late');
    }
    {
        const { w, A, id } = await linkedPair();
        w.db.auto = false;
        const archiving = A.prksSetNamedWorkspaceArchived(id, true);
        for (let i = 0; i < 50 && !w.db.waiting().length; i++) await env.settle(1);
        A.live = layout('a-before-commit');
        A.prksScheduleWorkspacePersistence(A.live);
        await drain(w.db);
        w.db.auto = true;
        assert('an archive retried after a late change succeeds', (await archiving).ok);
        assertEq('a change scheduled before the archive transaction ran is archived with it', w.title(id), 'a-before-commit');
    }
    {
        const { w, A, id } = await linkedPair();
        await A.prksSetActiveNamedWorkspace(null);
        A.live = layout('a1');
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        assert('a cancelled switch whose read fails succeeds', await A.prksSetActiveNamedWorkspace(id, { restore: true }));
        w.db.abort = null;
        assertEq('it relinks the workspace it set aside', A.prksActiveNamedWorkspaceId(), id);
        await edit(A, 'a-after');
        assertEq('the next edit reaches that workspace', w.title(id), 'a-after');
    }
    {
        const { w, A, B, id } = await linkedPair();
        await A.prksSetActiveNamedWorkspace(null);
        await B.prksSetNamedWorkspaceArchived(id, true);
        A.live = layout('a1');
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        await A.prksSetActiveNamedWorkspace(id, { restore: true });
        w.db.abort = null;
        await edit(A, 'a-after');
        assertEq('a link relinked without a read ends at the next change once archived', A.prksActiveNamedWorkspaceId(), null);
        assertEq('the archived value is kept', w.title(id), 'a1');
    }
    {
        const { w, B, id } = await linkedPair();
        const checked = await B.prksReadNamedWorkspace(id);
        B.live = layout('b-skipped');
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        assert('an open whose read fails links the revision it checked', await B.prksSetActiveNamedWorkspace(id, { revision: checked.revision, archives: checked.archives || 0 }));
        w.db.abort = null;
        await B.prksFlushWorkspacePersistence();
        assertEq('it writes the opened layout over that revision', w.title(id), 'b-skipped');
    }
    {
        const { w, B, id } = await linkedPair();
        B.live = layout('b0');
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        assertEq('an open with no checked revision whose read fails reports it', await B.prksSetActiveNamedWorkspace(id), false);
        w.db.abort = null;
        assertEq('it links nothing', B.prksActiveNamedWorkspaceId(), null);
    }
    {
        const { w, B, id } = await linkedPair();
        await B.prksDeleteNamedWorkspace(id);
        const other = await saved(B, 'Other', 'o0');
        await B.prksSetActiveNamedWorkspace(null);
        assertEq('an open of a deleted workspace reports it', await B.prksSetActiveNamedWorkspace(id), false);
        assert('fixture: another workspace exists', !!other);
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('a1');
        await B.prksSetActiveNamedWorkspace(id);
        w.db.auto = false;
        const archiving = A.prksSetNamedWorkspaceArchived(id, true);
        for (let i = 0; i < 50 && !w.db.waiting().length; i++) await env.settle(1);
        editQueued(B, 'b-closing');
        await env.settle(4);
        B.closePage();
        await drain(w.db);
        w.db.auto = true;
        assert('an archive with a closing page succeeds', (await archiving).ok);
        assertEq('it takes the change a page left until its transaction ran', w.title(id), 'b-closing');
        assertEq('the applied entry is removed', w.entries().length, 0);
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('a1');
        await B.prksSetActiveNamedWorkspace(id);
        w.db.auto = false;
        const copying = A.prksDuplicateNamedWorkspace(id, 'Copy');
        /* The settlement runs first; the copy transaction then waits while a page leaves a change and closes. */
        for (let i = 0; i < 50 && !w.db.waiting().length; i++) await env.settle(1);
        await w.db.runNext();
        for (let i = 0; i < 50 && !w.db.waiting().length; i++) await env.settle(1);
        editQueued(B, 'b-late');
        await env.settle(4);
        B.closePage();
        await drain(w.db);
        w.db.auto = true;
        const copy = await copying;
        assert('a duplicate with a closing page succeeds', copy.ok);
        assertEq('the copy takes the change a page left until its transaction ran', copy.ok && w.title(copy.workspace.id), 'b-late');
        assertEq('the source takes it too', w.title(id), 'b-late');
        assertEq('the entry the copy applied is removed', w.entries().length, 0);
        assertEq('A learned the revision its copy applied: its next edit persists', (await edit(A, 'a-after-copy'), w.title(id)), 'a-after-copy');
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('a1');
        await B.prksSetActiveNamedWorkspace(id);
        assert('fixture: A settles the workspace', await A.prksSettleNamedWorkspace(id));
        w.db.auto = false;
        editQueued(B, 'b-late');
        await env.settle(4);
        B.closePage();
        w.db.auto = true;
        const read = await A.prksReadNamedWorkspace(id);
        assertEq('the final open check reads a change a page left after the settlement', read && read.workspace.tabs[0].title, 'b-late');
        assertEq('the entry the read applied is removed', w.entries().length, 0);
        assertEq('A learned the revision its read applied: its next edit persists', (await edit(A, 'a-after-read'), w.title(id)), 'a-after-read');
    }
    {
        const { w, A, B, id } = await linkedPair();
        const C = await w.open('c0');
        const D = await w.open('d0');
        for (const p of [B, C, D]) {
            p.live = layout('a1');
            assert('fixture: the page links the workspace', await p.prksSetActiveNamedWorkspace(id));
        }
        const good = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, good, { record: '{broken' }));
        await edit(B, 'b-owed');
        await env.settle();
        assertEq('fixture: B leaves an obligation', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'b-owed');
        w.db.auto = false;
        editQueued(A, 'a-stale');
        await env.settle(4);
        A.closePage();
        w.db.auto = true;
        w.db.stores.records.set(id, good);
        const read = await C.prksReadNamedWorkspace(id);
        assertEq('a read applies the obligation before a stale entry', read && read.workspace.tabs[0].title, 'b-owed');
        await env.settle();
        assertEq('a page that only heard of it learns the revision: its next edit persists', (await edit(D, 'd-after'), w.title(id)), 'd-after');
    }
    for (const how of ['start', 'link']) {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('a1');
        await B.prksSetActiveNamedWorkspace(id);
        let C = null;
        if (how === 'link') {
            C = await w.open('c0');
            await C.prksSetActiveNamedWorkspace(null);
        }
        const good = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, good, { record: '{broken' }));
        await edit(B, 'b-owed');
        await env.settle();
        assertEq(how + ': fixture: B leaves an obligation', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'b-owed');
        w.db.stores.records.set(id, good);
        if (how === 'start') C = await w.open('c0');
        else C.live = layout('b-owed');
        if (how === 'link') assert('link: C links the repaired workspace', await C.prksSetActiveNamedWorkspace(id));
        await env.settle();
        assertEq(how + ': the obligation applies', w.title(id), 'b-owed');
        assertEq(how + ': a page that only heard of it learns the revision: its next edit persists', (await edit(A, 'a-after-' + how), w.title(id)), 'a-after-' + how);
    }
    {
        const { w, A, B, id } = await linkedPair();
        w.bus.auto = false;
        assert('B archives the workspace', (await B.prksSetNamedWorkspaceArchived(id, true)).ok);
        assert('B restores it', (await B.prksSetNamedWorkspaceArchived(id, false)).ok);
        assertEq('fixture: A has not heard of it', A.prksActiveNamedWorkspaceId(), id);
        const read = await A.prksReadNamedWorkspace(id);
        assertEq('a read of a workspace archived and restored elsewhere ends the link', A.prksActiveNamedWorkspaceId(), null);
        assert('reopening links the workspace again', await A.prksSetActiveNamedWorkspace(id, { revision: read.revision, archives: read.archives || 0 }));
        assertEq('the next edit after reopening persists', (await edit(A, 'a-reopened'), w.title(id)), 'a-reopened');
        w.bus.auto = true;
        await env.settle();
    }
    {
        const { w, A, B, id } = await linkedPair();
        const checked = await B.prksReadNamedWorkspace(id);
        A.live = layout('a-saved');
        assert('A saves after B checked the record', (await A.prksSaveNamedWorkspace('', A.live, { id: id })).ok);
        B.live = layout('b-skipped');
        await B.prksSetActiveNamedWorkspace(id, { revision: checked.revision, archives: checked.archives || 0 });
        await B.prksFlushWorkspacePersistence();
        assertEq('an open never replaces a save made after its check', w.title(id), 'a-saved');
    }
    {
        const { w, B, id } = await linkedPair();
        const checked = await B.prksReadNamedWorkspace(id);
        B.live = layout('b-skipped');
        assert('B opens the checked revision', await B.prksSetActiveNamedWorkspace(id, { revision: checked.revision, archives: checked.archives || 0 }));
        await B.prksFlushWorkspacePersistence();
        assertEq('an open writes a skipped tab over the revision it checked', w.title(id), 'b-skipped');
    }
    {
        const { w, A, B, id } = await linkedPair();
        assertEq('an archived workspace refuses Update', (await B.prksSetNamedWorkspaceArchived(id, true), (await A.prksSaveNamedWorkspace('', layout('x'), { id: id })).error), 'archived');
        assert('restore', (await A.prksSetNamedWorkspaceArchived(id, false)).ok);
        assertEq('restore relinks nobody', A.prksActiveNamedWorkspaceId(), null);
        assertEq('restore keeps the archive count', w.row(id).record.archives, 1);
    }
    {
        const { w, A, B, id } = await linkedPair();
        const other = await saved(B, 'Other', 'o0');
        await B.prksSetActiveNamedWorkspace(null);
        B.live = layout('o0');
        assert('opening a workspace links it', await B.prksSetActiveNamedWorkspace(other));
        await edit(B, 'o1');
        assertEq('the opened workspace takes edits', w.title(other), 'o1');
        assertEq('the other workspace is untouched', w.title(id), 'a1');
    }
}

async function reloads() {
    {
        const w = profile();
        const A = await w.open('a0');
        const B = await w.open('b0');
        await edit(A, 'a-written');
        const x = await saved(B, 'X', 'b-linked');
        await edit(B, 'b-linked2');
        A.live = layout('a-written');
        const c = await saved(A, 'C', 'a-written');
        await env.settle();
        const R = await w.open();
        assertEq('a save never replaces the link beside another page\'s autosave', R.prksActiveNamedWorkspaceId(), x);
        assertEq('the reload restores that page\'s layout', R.restored.tabs[0].title, 'b-linked2');
        assert('fixture: C exists', !!c);
    }
    {
        const { w, A, id } = await linkedPair();
        A.closePage();
        const R = await w.open();
        assertEq('a reload links its workspace', R.prksActiveNamedWorkspaceId(), id);
        assertEq('it restored the linked layout', R.restored.tabs[0].title, 'a1');
    }
    {
        const { w, A, B, id } = await linkedPair();
        A.closePage();
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        const R = await w.open();
        assertEq('a reload never links a workspace that moved on', R.prksActiveNamedWorkspaceId(), null);
        await edit(R, 'r1');
        assertEq('its edits stay out of the workspace', w.title(id), 'b-update');
    }
    {
        const { w, A, B, id } = await linkedPair();
        await edit(B, 'b-autosave');
        A.closePage();
        const R = await w.open();
        assertEq('another page\'s autosave breaks the link', R.prksActiveNamedWorkspaceId(), null);
    }
    {
        const { w, A, id } = await linkedPair();
        A.closePage();
        w.db.auto = false;
        const R = await w.open(null, { pending: true });
        await edit(R, 'r-early').catch(() => {});
        const ready = R.prksWorkspacePersistenceReady();
        await drain(w.db);
        w.db.auto = true;
        await ready;
        await R.prksFlushWorkspacePersistence();
        assertEq('an edit made before the link was decided reaches the workspace', w.title(id), 'r-early');
        assertEq('the reload linked', R.prksActiveNamedWorkspaceId(), id);
    }
}

function staticHistory(hash) {
    let href = 'http://127.0.0.1/' + hash;
    return {
        getHash: () => new URL(href).hash,
        getHref: () => href,
        getState: () => null,
        pushState: (_s, url) => { href = url; },
        replaceState: (_s, url) => { href = url; },
    };
}

/* A page that loads a cached i18n.js from an older build keeps every tab of the linked workspace. */
async function olderRuntime() {
    const routes = ['#/folders', '#/tags', '#/people', '#/concepts', '#/works/W1', '#/works/W2', '#/people/P1', '#/playlists'];
    const eight = {
        tabs: routes.map((route, i) => ({ id: 'tab-' + (i + 1), route: route, title: ['Folders', 'Tags', 'People', 'Not found', 'Paper', 'Book', 'Adorno', 'Playlists'][i] })),
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    const w = profile();
    const A = await w.open('a0');
    A.live = eight;
    const saved8 = await A.prksSaveNamedWorkspace('Eight', A.live);
    const id = saved8.workspace.id;
    A.prksScheduleWorkspacePersistence(A.live);
    await A.prksFlushWorkspacePersistence();
    A.closePage();
    const R = await w.open();
    assertEq('fixture: the reload links the eight-tab workspace', R.prksActiveNamedWorkspaceId(), id);
    const i18n = globalThis.prksI18n;
    const english = i18n.english;
    delete i18n.english;
    try {
        const tabs = createPrksWorkspaceTabs({
            parseRoute: nav.prksParseRoute,
            routeLoadingTitle: nav.prksRouteLoadingTitle,
            routeTitle: nav.prksRouteTitle,
            defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
            routeTabIcon: nav.prksRouteTabIcon,
            historyAdapter: staticHistory('#/folders'),
            loadSnapshot: () => JSON.parse(JSON.stringify(R.restored)),
        });
        tabs.bootstrap('#/folders');
        R.live = tabs.snapshot();
        assertEq('an older runtime restores every tab', R.live.tabs.length, 8);
        assertEq('an older runtime keeps a recognized label', R.live.tabs[1].title, 'Tags');
        assertEq('an older runtime keeps another label', R.live.tabs[3].title, 'Not found');
        R.prksScheduleWorkspacePersistence(R.live);
        await R.prksFlushWorkspacePersistence();
        const read = await R.prksReadNamedWorkspace(id);
        assertEq('the named workspace keeps every tab after the flush', read && read.workspace.tabs.length, 8);
        assertEq('the named workspace keeps the record titles', read && read.workspace.tabs[4].title, 'Paper');
    } finally {
        i18n.english = english;
    }
}

function withoutTitleKind(layout) {
    return layout && Object.assign({}, layout, {
        tabs: layout.tabs.map(function (tab) {
            const copy = Object.assign({}, tab);
            delete copy.titleKind;
            return copy;
        }),
    });
}

/* A cached workspace model that drops `titleKind` still stores a resolved built-in title the restore recognizes. */
async function olderModel() {
    const older = Object.assign({}, env.MODEL, {
        serializePersistedWorkspace: (state) => withoutTitleKind(env.MODEL.serializePersistedWorkspace(state)),
    });
    const w = profile();
    const A = env.loadPage({
        storage: w.storage,
        db: w.db,
        bus: w.bus,
        snapshot: (ctx) => ctx.live,
        globals: { prksWorkspaceModel: older, addEventListener: function () {} },
    });
    await A.prksWorkspacePersistenceReady();
    A.live = {
        tabs: [
            { id: 'tab-1', route: '#/folders', title: 'Folders', titleBuiltIn: 'route' },
            { id: 'tab-2', route: '#/people/groups', title: 'Groups', titleBuiltIn: 'route' },
        ],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
    const saved2 = await A.prksSaveNamedWorkspace('Groups', A.live);
    const id = saved2.workspace.id;
    A.prksScheduleWorkspacePersistence(A.live);
    await A.prksFlushWorkspacePersistence();
    const autosave = JSON.parse(w.storage.data[AUTOSAVE]);
    const autosaveTab = (autosave.workspace || autosave).tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('older model: the autosave keeps the resolved title as text', autosaveTab && autosaveTab.title, 'Groups');
    const read = await A.prksReadNamedWorkspace(id);
    const named = read.workspace.tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('older model: the named workspace keeps the resolved title as text', named.title, 'Groups');
    const tabs = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTitle: nav.prksRouteTitle,
        defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
        routeTabIcon: nav.prksRouteTabIcon,
        historyAdapter: staticHistory('#/folders'),
        loadSnapshot: () => JSON.parse(JSON.stringify(read.workspace)),
    });
    tabs.bootstrap('#/folders');
    const restored = tabs.snapshot().tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('older model: a current restore shows the resolved title', restored.title, 'Groups');
    assertEq('older model: a current restore treats it as built-in', restored.titleBuiltIn, 'route');
}

/* A tab from an older build reads the stored English title; a current reader then names the tab in its language. */
async function olderReader() {
    const older = Object.assign({}, env.MODEL, {
        serializePersistedWorkspace: (state) => withoutTitleKind(env.MODEL.serializePersistedWorkspace(state)),
    });
    const w = profile();
    const N = await w.open('n0');
    const live = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTitle: nav.prksRouteTitle,
        defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
        routeTabIcon: nav.prksRouteTabIcon,
        historyAdapter: staticHistory('#/folders'),
    });
    live.bootstrap('#/folders');
    await live.navigate('#/people/groups', { target: 'new-tab', activate: false });
    const groups = live.snapshot().tabs.find((tab) => tab.route === '#/people/groups');
    live.setResolvedTitleForTab(groups.id, '#/people/groups', nav.prksRouteTitle('#/people/groups'), null, true);
    N.live = live.snapshot();
    const id = (await N.prksSaveNamedWorkspace('Groups', N.live)).workspace.id;
    const first = (await N.prksReadNamedWorkspace(id)).workspace.tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('new writer: the resolved title is stored in English', first.title, 'Groups');
    assertEq('new writer: the resolved title is stored with its kind', first.titleKind, 'route');

    const O = env.loadPage({
        storage: w.storage,
        db: w.db,
        bus: w.bus,
        snapshot: (ctx) => ctx.live,
        globals: { prksWorkspaceModel: older, addEventListener: function () {} },
    });
    await O.prksWorkspacePersistenceReady();
    const oldRead = withoutTitleKind((await O.prksReadNamedWorkspace(id)).workspace);
    const oldPage = createPrksWorkspaceTabs({
        parseRoute: nav.prksParseRoute,
        routeLoadingTitle: nav.prksRouteLoadingTitle,
        routeTabIcon: nav.prksRouteTabIcon,
        historyAdapter: staticHistory('#/folders'),
        loadSnapshot: () => JSON.parse(JSON.stringify(oldRead)),
    });
    oldPage.bootstrap('#/folders');
    const oldGroups = oldPage.snapshot().tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('old reader: shows the stored English title', oldGroups.title, 'Groups');
    O.live = Object.assign({}, oldPage.snapshot(), {
        tabs: oldPage.snapshot().tabs.map((tab) => Object.assign({}, tab, { titleBuiltIn: null })),
    });
    const rewrite = await O.prksSaveNamedWorkspace('', O.live, { id: id });
    assert('old reader: rewrites the same workspace', rewrite.ok, JSON.stringify(rewrite));
    const second = (await O.prksReadNamedWorkspace(id)).workspace.tabs.find((tab) => tab.route === '#/people/groups');
    assertEq('old reader: keeps the English title', second.title, 'Groups');

    const i18n = globalThis.prksI18n;
    i18n.setPreference('en-XA');
    try {
        const stored = (await N.prksReadNamedWorkspace(id)).workspace;
        const current = createPrksWorkspaceTabs({
            parseRoute: nav.prksParseRoute,
            routeLoadingTitle: nav.prksRouteLoadingTitle,
            routeTitle: nav.prksRouteTitle,
            defaultRouteLabelKind: nav.prksDefaultRouteLabelKind,
            routeTabIcon: nav.prksRouteTabIcon,
            historyAdapter: staticHistory('#/folders'),
            loadSnapshot: () => JSON.parse(JSON.stringify(stored)),
        });
        current.bootstrap('#/folders');
        const back = current.snapshot().tabs.find((tab) => tab.route === '#/people/groups');
        assertEq('new reader: names the tab in the active language', back.title, nav.prksRouteTitle('#/people/groups'));
        assert('new reader: the title is translated', back.title.indexOf('\u27e6') === 0, back.title);
    } finally {
        i18n.setPreference('en');
    }
}

/* A damaged record is never written, listed or removed; a change to it waits as its obligation. */
async function damage() {
    const { w, A, B, id } = await linkedPair();
    const good = w.row(id);
    w.db.stores.records.set(id, Object.assign({}, good, { record: '{broken' }));
    assertEq('a change to it reports success', await edit(A, 'a2'), true);
    await env.settle();
    assertEq('a damaged record is not listed', B.prksListNamedWorkspaces().length, 0);
    assertEq('the damaged value is not written', w.row(id).record, '{broken');
    assertEq('the change waits as its obligation', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'a2');
    assertEq('the page stays linked', A.prksActiveNamedWorkspaceId(), id);
    assertEq('the page may leave', await A.prksSetActiveNamedWorkspace(null), true);
    assertEq('archive refuses a damaged record', (await B.prksSetNamedWorkspaceArchived(id, true)).error, 'not_found');
    assertEq('delete refuses a damaged record', (await B.prksDeleteNamedWorkspace(id)).error, 'not_found');
    assertEq('the damaged value stays', w.row(id).record, '{broken');
    w.db.stores.records.set(id, good);
    assert('opening the repaired record settles', await B.prksSettleNamedWorkspace(id));
    assertEq('the obligation applied once the record read again', w.title(id), 'a2');
    assertEq('the applied obligation is removed', w.db.stores.obligations.size, 0);

    {
        await A.prksSetActiveNamedWorkspace(id);
        w.bus.auto = false;
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        const repaired = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, repaired, { record: '{broken' }));
        await edit(A, 'a-unaware');
        assertEq('a change made before the page saw a save waits as an obligation', w.db.stores.obligations.size, 1);
        w.db.stores.records.set(id, repaired);
        await B.prksSettleNamedWorkspace(id);
        assertEq('it never replaces that save once the record reads again', w.title(id), 'b-update');
        assertEq('the dropped obligation is removed', w.db.stores.obligations.size, 0);
        w.bus.auto = true;
        await env.settle();
    }

    {
        const { w, A, B, id } = await linkedPair();
        w.bus.auto = false;
        assert('archive', (await B.prksSetNamedWorkspaceArchived(id, true)).ok);
        assert('restore', (await B.prksSetNamedWorkspaceArchived(id, false)).ok);
        B.live = layout('b-gen1');
        assert('B opens the restored workspace', await B.prksSetActiveNamedWorkspace(id));
        await B.prksFlushWorkspacePersistence();
        const restored = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, restored, { record: '{broken' }));
        await edit(B, 'b-owed');
        await edit(A, 'a-gen0');
        assertEq('a change linked before an archive leaves the later obligation', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'b-owed');
        assertEq('it keeps the later archive count', w.db.stores.obligations.get(id).archives, 1);
        assertEq('it ends the link of the page that missed the archive', A.prksActiveNamedWorkspaceId(), null);
        w.db.stores.records.set(id, restored);
        await A.prksSettleNamedWorkspace(id);
        assertEq('the later obligation applies once the record reads again', w.title(id), 'b-owed');
        w.bus.auto = true;
        await env.settle();
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('a1');
        assert('B opens the same revision', await B.prksSetActiveNamedWorkspace(id));
        w.bus.auto = false;
        const good = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, good, { record: '{broken' }));
        await edit(B, 'b-first');
        await edit(A, 'a-second');
        assertEq('of two changes over one revision the first stays owed', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'b-first');
        w.db.stores.records.set(id, good);
        await A.prksSettleNamedWorkspace(id);
        assertEq('it applies once the record reads again', w.title(id), 'b-first');
        await edit(A, 'a-after');
        assertEq('the page that applied it learned its revision: its next edit writes over it', w.title(id), 'a-after');
        w.bus.auto = true;
        await env.settle();
    }

    w.db.stores.records.set(id, Object.assign({}, w.row(id), { record: '{broken' }));
    w.db.auto = false;
    const C = await (async () => {
        const page = await w.open(null, { pending: true });
        return page;
    })();
    await drain(w.db);
    w.db.auto = true;
    await C.prksWorkspacePersistenceReady();
    assertEq('a reload does not link a damaged record', C.prksActiveNamedWorkspaceId(), null);
}

async function migration() {
    const id = 'ws-legacy01';
    function legacy(w, title, savedAt, extra) {
        w.storage.setItem(LEGACY + id, JSON.stringify(Object.assign({ version: 1, id: id, name: 'Legacy', savedAt: savedAt, workspace: storedLayout(title) }, extra || {})));
    }
    /** The autosave with a legacy link that vouches for it. */
    function hint(w, title, at, archives) {
        const text = JSON.stringify(storedLayout(title));
        w.storage.setItem(AUTOSAVE, text);
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        const link = { id: id, layout: text.length + ':' + (hash >>> 0).toString(16), at: at };
        if (archives !== undefined) link.archives = archives;
        w.storage.setItem(ACTIVE, JSON.stringify(link));
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('pending') }));
        const P = await w.open();
        assertEq('migration imports a legacy record', P.prksListNamedWorkspaces().map((s) => s.name).join(','), 'Legacy');
        assertEq('migration folds in a newer pending layout', w.title(id), 'pending');
        assertEq('migration removes the legacy keys', Object.keys(w.storage.data).filter((k) => k.indexOf(LEGACY) === 0 || k.indexOf(LEGACY_PENDING) === 0).length, 0);
    }
    {
        const w = profile();
        legacy(w, 'newer', 3000);
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('older') }));
        await w.open();
        assertEq('migration ignores an older pending layout', w.title(id), 'newer');
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        hint(w, 'hinted', 2000);
        const P = await w.open();
        assertEq('migration folds in the layout the legacy link vouched for', w.title(id), 'hinted');
        assertEq('the reload links the migrated workspace', P.prksActiveNamedWorkspaceId(), id);
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        let aborts = 1;
        w.db.abort = (job) => job.mode === 'readwrite' && aborts-- > 0;
        const P = await w.open();
        assertEq('a failed import lists nothing', P.prksListNamedWorkspaces().length, 0);
        assert('a failed import keeps the legacy record', w.storage.getItem(LEGACY + id) !== null);
        const again = await P.prksSaveNamedWorkspace('New', layout('n'));
        assert('the next write retries the import first', again.ok && w.title(id) === 'old');
        assertEq('the legacy keys go once the import committed', w.storage.getItem(LEGACY + id), null);
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        w.db.unavailable = true;
        const P = await w.open();
        assertEq('an unavailable database refuses saves', (await P.prksSaveNamedWorkspace('New', layout('n'))).error, 'unavailable');
        assert('an unavailable database keeps the legacy record', w.storage.getItem(LEGACY + id) !== null);
        w.db.unavailable = false;
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        const kept = { id: id, record: { version: 1, id: id, name: 'Kept', savedAt: 5000, workspace: storedLayout('kept') }, writer: { page: 'pX', seq: 4 }, rev: 3 };
        w.db.stores.records.set(id, kept);
        await w.open();
        assertEq('migration never replaces a record already imported', w.title(id), 'kept');
        assertEq('it still removes the legacy keys', w.storage.getItem(LEGACY + id), null);
    }
    {
        const w = profile();
        w.storage.setItem(LEGACY + id, '{broken');
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('owed') }));
        const P = await w.open();
        assertEq('a damaged legacy record is imported as it is', w.row(id).record, '{broken');
        assertEq('it is not listed', P.prksListNamedWorkspaces().length, 0);
        assertEq('its pending layout becomes its obligation', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'owed');
    }
    {
        const w = profile();
        legacy(w, 'aaa', 2000);
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('zzz') }));
        await w.open();
        assertEq('on equal times migration takes the greater layout shape', w.title(id), 'zzz');
    }
    {
        const w = profile();
        legacy(w, 'zzz', 2000);
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('aaa') }));
        await w.open();
        assertEq('on equal times migration keeps a record of the greater shape', w.title(id), 'zzz');
    }
    {
        const w = profile();
        w.storage.setItem(LEGACY + id, '{broken');
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 1, at: 1000, workspace: storedLayout('later-archive') }));
        hint(w, 'earlier-archive', 3000, 0);
        await w.open();
        assertEq('for a damaged legacy record the later archive count wins over the later time', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'later-archive');
        assertEq('the obligation keeps that archive count', w.db.stores.obligations.get(id).archives, 1);
    }
    {
        const w = profile();
        w.storage.setItem(LEGACY + id, '{broken');
        w.storage.setItem(LEGACY_PENDING + id, JSON.stringify({ version: 1, id: id, archives: 0, at: 2000, workspace: storedLayout('aaa') }));
        hint(w, 'zzz', 2000, 0);
        await w.open();
        assertEq('for a damaged legacy record equal times take the greater layout shape', w.db.stores.obligations.get(id).workspace.tabs[0].title, 'zzz');
    }
    {
        /* Two pages start on one profile: the import runs once per id and both list it. */
        const w = profile();
        legacy(w, 'old', 1000);
        const P = await w.open();
        const Q = await w.open();
        assertEq('a second start imports nothing again', w.db.stores.records.size, 1);
        assertEq('both pages list the import', P.prksListNamedWorkspaces().length + Q.prksListNamedWorkspaces().length, 2);
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        const P = await w.open(null, { pending: true });
        P.storage.fail = (o, k) => o === 'remove' && k.indexOf(LEGACY) === 0;
        await P.prksWorkspacePersistenceReady();
        P.storage.fail = null;
        assert('a failed key removal leaves the legacy record', w.storage.getItem(LEGACY + id) !== null);
        assert('delete the imported workspace', (await P.prksDeleteNamedWorkspace(id)).ok);
        await w.open();
        assertEq('a legacy key left behind never brings back a deleted workspace', w.row(id), undefined);
        assertEq('the next start removes it', w.storage.getItem(LEGACY + id), null);
    }
    {
        const w = profile();
        legacy(w, 'old', 1000);
        const removed = [];
        w.db.onCommit = () => removed.push(w.storage.getItem(LEGACY + id) !== null);
        await w.open();
        assertEq('the legacy keys stay until the import committed', removed[0], true);
    }
}

/* Rules carried over from the localStorage design. */
async function carriedRules() {
    {
        const { w, B, id } = await linkedPair();
        w.db.stores.records.set('ws-other01', Object.assign({}, w.row(id), { id: 'ws-other01' }));
        await B.prksFlushWorkspacePersistence();
        assertEq('a record stored under another id is refused', await B.prksReadNamedWorkspace('ws-other01'), null);
        assertEq('it is not renamed', (await B.prksRenameNamedWorkspace('ws-other01', 'X')).error, 'not_found');
    }
    {
        const { w, A, B, id } = await linkedPair();
        const other = await saved(B, 'Other', 'o0');
        assert('A unlinks for a switch', await A.prksSetActiveNamedWorkspace(null));
        A.live = layout('o0', 'tab-9');
        assert('A opens the other workspace', await A.prksSetActiveNamedWorkspace(other));
        const pair = JSON.parse(w.storage.getItem(ACTIVE));
        assertEq('a switch stores its link beside the layout it committed', pair.id, other);
        assertEq('the autosave holds the committed layout', JSON.parse(w.storage.getItem(AUTOSAVE)).tabs[0].title, 'o0');
        assertEq('fresh tab ids from opening are not a change', w.row(other).rev, 1);
        await A.prksFlushWorkspacePersistence();
        assertEq('the workspace left is untouched', w.title(id), 'a1');
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        A.prksScheduleWorkspacePersistence(A.live);
        await A.prksFlushWorkspacePersistence();
        assertEq('an unchanged flush leaves a newer save alone', w.title(id), 'b-update');
    }
    {
        const { w, A, B } = await linkedPair();
        const other = await saved(B, 'Other', 'o0');
        await edit(B, 'o1');
        assert('A unlinks', await A.prksSetActiveNamedWorkspace(null));
        assertEq('unlinking leaves the link another page stored', JSON.parse(w.storage.getItem(ACTIVE)).id, other);
    }
    {
        const { A, B, id } = await linkedPair();
        await B.prksSetNamedWorkspaceArchived(id, true);
        await env.settle();
        assertEq('archiving elsewhere ends the link', A.prksActiveNamedWorkspaceId(), null);
        await B.prksSetNamedWorkspaceArchived(id, false);
        await env.settle();
        assertEq('restoring elsewhere does not relink', A.prksActiveNamedWorkspaceId(), null);
        assert('opening it again links it', await A.prksSetActiveNamedWorkspace(id));
        assertEq('the reopened workspace is active', A.prksActiveNamedWorkspaceId(), id);
    }
    {
        const { w, A, B, id } = await linkedPair();
        B.live = layout('b-update');
        await B.prksSaveNamedWorkspace('', B.live, { id: id });
        await env.settle();
        const rev = w.row(id).rev;
        await A.prksSetActiveNamedWorkspace(null);
        A.live = layout('a1');
        await A.prksSetActiveNamedWorkspace(id, { restore: true });
        await A.prksFlushWorkspacePersistence();
        assertEq('a cancelled switch with an unchanged layout keeps a save it saw before', w.title(id), 'b-update');
        assertEq('it keeps that revision', w.row(id).rev, rev);
    }
    {
        const { w, A, B, id } = await linkedPair();
        await B.prksSetNamedWorkspaceArchived(id, true);
        await B.prksSetNamedWorkspaceArchived(id, false);
        await env.settle();
        A.live = layout('a-update');
        assert('Update after archive and restore', (await A.prksSaveNamedWorkspace('', A.live, { id: id })).ok);
        assertEq('Update relinks the workspace', A.prksActiveNamedWorkspaceId(), id);
        assertEq('Update keeps the archive count', w.row(id).record.archives, 1);
        assertEq('later edits reach it', (await edit(A, 'a2'), w.title(id)), 'a2');
    }
    {
        const { w, A, id } = await linkedPair();
        await A.prksSetActiveNamedWorkspace(null);
        const good = w.row(id);
        w.db.stores.records.set(id, Object.assign({}, good, { record: '{broken' }));
        assert('a cancelled switch to a damaged workspace', await A.prksSetActiveNamedWorkspace(id, { restore: true }));
        assertEq('it stays linked under its archive count', A.prksActiveNamedWorkspaceId(), id);
        await edit(A, 'a2');
        w.db.stores.records.set(id, good);
        await A.prksSettleNamedWorkspace(id);
        assertEq('its change applies once the record reads again', w.title(id), 'a2');
    }
    {
        const { w, A, id } = await linkedPair();
        // A Secondary leaf on a route that cannot tile.
        A.live = { tabs: [{ id: 'tab-1', route: '#/works/W1', title: 'x' }, { id: 'tab-2', route: '#/people', title: 'y' }], mainTabId: 'tab-1', secondaryTree: { type: 'leaf', tabId: 'tab-2' }, mode: 'tiled', mainSplitRatio: 0.58 };
        A.prksScheduleWorkspacePersistence(A.live);
        await A.prksFlushWorkspacePersistence();
        assertEq('an unpersistable layout removes the autosave', w.storage.getItem(AUTOSAVE), null);
        assertEq('and the link beside it', w.storage.getItem(ACTIVE), null);
        assertEq('the workspace keeps its last layout', w.title(id), 'a1');
        const R = await w.open();
        assertEq('a fresh page then writes no workspace', R.prksActiveNamedWorkspaceId(), null);
    }
    {
        const { w, A, id } = await linkedPair();
        A.live = layout('a2');
        A.prksScheduleWorkspacePersistence(A.live);
        assert('archive within the debounce window', (await A.prksSetNamedWorkspaceArchived(id, true)).ok);
        assertEq('the archived value holds the newest layout', w.title(id), 'a2');
    }
    {
        const { w, A, id } = await linkedPair();
        A.storage.fail = (o, k) => o === 'set' && k === AUTOSAVE;
        await edit(A, 'a2');
        A.storage.fail = null;
        A.closePage();
        const R = await w.open();
        assertEq('a failed autosave write: the workspace still takes the change', w.title(id), 'a2');
        assertEq('a fresh page restoring the older autosave does not link', R.prksActiveNamedWorkspaceId(), null);
    }
    {
        let clock = 10000;
        const w = profile();
        w.now = () => clock;
        const A = await w.open('a0');
        const id = await saved(A, 'Clock', 'a0');
        const first = w.row(id).record.savedAt;
        clock = 5000;
        await edit(A, 'a1');
        assertEq('a change applies when the clock goes back', w.title(id), 'a1');
        assert('the save time never goes back', w.row(id).record.savedAt >= first);
        await edit(A, 'a2');
        assertEq('a change applies on a clock that stands still', w.title(id), 'a2');
    }
}

async function run() {
    await basics();
    await lifecycleAgainstAutosave();
    await staleChanges();
    await interruptedWrites();
    await leavingWhileOwing();
    await switching();
    await reloads();
    await olderRuntime();
    await olderModel();
    await olderReader();
    await damage();
    await migration();
    await carriedRules();
    if (failed) {
        console.log(failed + ' failed, ' + passed + ' passed');
        process.exit(1);
    }
    console.log('All ' + passed + ' named workspace checks passed, 0 failed');
}

run().catch(function (err) {
    console.error(err);
    process.exit(1);
});
