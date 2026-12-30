#!/usr/bin/env node
'use strict';

/*
 * Model-based test of named workspace persistence. Several pages share one browser profile. A random schedule
 * starts operations, runs queued transactions in any order across pages, delivers broadcasts, aborts transactions,
 * fails localStorage writes, closes pages with or without their queued transactions, damages and repairs records,
 * and moves the clock. Every committed transaction is checked against the rules below,
 * and once the faults stop every page must settle, save and leave.
 *
 * PRKS_MODEL_SEED, PRKS_MODEL_SEQUENCES and PRKS_MODEL_STEPS pick the schedules; PRKS_MODEL_TRACE prints each step.
 */

const path = require('path');

const rootDir = path.resolve(__dirname, '../..');
require(path.join(rootDir, 'frontend/js/i18n.js'));
require(path.join(rootDir, 'frontend/js/navigation.js'));
const env = require('./lib/workspace_persistence_env.js');

const model = env.MODEL;
const AUTOSAVE = 'prks.workspace.v1:' + env.SCOPE;
const UNSAVED = 'prks.workspace.unsaved.v1:' + env.SCOPE + ':';
const ACTIVE = 'prks.workspace.active.v1:' + env.SCOPE;

let passed = 0;
let failed = 0;
const failures = [];

function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function layout(title, tabId, route) {
    const tab = tabId || 'tab-1';
    return { tabs: [{ id: tab, route: route || '#/people', title: title }], mainTabId: tab, secondaryTree: null, mode: 'stacked', mainSplitRatio: 0.58 };
}

function parse(row) {
    if (!row) return null;
    try {
        const result = model.parseNamedWorkspace(row.record, {});
        return result.ok && result.value.id === row.id ? result.value : null;
    } catch (_e) {
        return null;
    }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const titleOf = (record) => record.workspace.tabs[0].title;

/** Lets every microtask of every page run. */
async function tick() {
    for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
}

async function runSequence(seed, steps) {
    const rand = mulberry32(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const chance = (p) => rand() < p;
    const storage = env.createStorage();
    const db = env.createDatabase();
    const bus = env.createBus();
    db.auto = false;
    bus.auto = false;
    const clock = { now: 1700000000000 };
    const log = [];
    const pages = [];
    /* Changes by `page:seq`, from the trace each page writes as it stages a change. */
    const changes = new Map();
    /* Pages that wrote layouts into each workspace: autosaved changes and explicit saves. */
    const writers = new Map();
    const deleted = new Set();
    /* Locked at some time: such a workspace drops the changes made while it was locked. */
    const everLocked = new Set();
    const damaged = new Map();
    let titles = 0;
    let events = 0;
    let quiet = false;

    function check(name, ok, detail) {
        if (ok) {
            passed += 1;
            return;
        }
        failed += 1;
        if (failures.length < 40) failures.push('seed ' + seed + ' step ' + log.length + ': ' + name + (detail ? ' (' + detail + ')' : '') + (process.env.PRKS_MODEL_TRACE ? '' : '\n      ' + log.slice(-8).join('\n      ')));
    }

    function wrote(id, page) {
        if (!writers.has(id)) writers.set(id, new Set());
        writers.get(id).add(page);
    }

    /* ---- Rules checked at every commit ---- */
    db.onCommit = function ({ job, before, after }) {
        before.records.forEach(function (b, id) {
            if (after.records.has(id)) return;
            check('only a readable record is deleted', !!parse(b));
            deleted.add(id);
        });
        after.records.forEach(function (a, id) {
            const b = before.records.get(id);
            if (a === b) return;
            const ar = parse(a);
            if (!b) {
                check('a deleted workspace never comes back', !deleted.has(id), id);
                check('a new workspace is readable', !!ar);
                return;
            }
            const br = parse(b);
            check('a damaged value is never written', !!br, id);
            check('a value is never damaged by a write', !!ar, id);
            if (!br || !ar) return;
            const bArch = br.archives || 0;
            const aArch = ar.archives || 0;
            check('the archive count never goes back', aArch >= bArch, bArch + ' -> ' + aArch);
            if (aArch > bArch) check('only Archive raises the archive count', aArch === bArch + 1 && ar.archived && !br.archived);
            if (ar.archived && !br.archived) check('Archive raises the archive count by one', aArch === bArch + 1, bArch + ' -> ' + aArch);
            check('the save time never goes back', ar.savedAt >= br.savedAt, br.savedAt + ' -> ' + ar.savedAt);
            if (ar.locked) {
                everLocked.add(id);
                check('a locked workspace has one layout', !ar.start, id);
            }
            const sameWriter = a.writer.page === b.writer.page && a.writer.seq === b.writer.seq;
            const sameLayout = JSON.stringify(ar.workspace) === JSON.stringify(br.workspace);
            if (br.archived && !ar.archived) check('Restore changes only the archive flag', sameWriter && sameLayout && a.rev === b.rev && aArch === bArch);
            if (br.locked && ar.locked) check('a locked workspace keeps its layout', sameWriter && sameLayout, id);
            if (sameWriter) {
                if (!!ar.locked === !!br.locked) check('a write keeping the writer keeps the starting layout', same(ar.start, br.start), id);
                check('a write keeping the writer keeps the layout', sameLayout, id);
                check('a write keeping the writer keeps the revision', a.rev === b.rev);
                return;
            }
            check('a layout write never lands on an archived workspace', !br.archived, id);
            if (ar.archived) {
                /* Archive applies the entries other pages left, in order, then archives the last one's layout. */
                const c = changes.get(a.writer.page + ':' + a.writer.seq);
                check('Archive writes only changes pages left', !!c && c.archives === bArch && a.rev > b.rev, id);
                if (c) check('an archived change keeps its own layout', titleOf(ar) === c.title, titleOf(ar) + ' != ' + c.title);
                return;
            }
            /* One transaction may first apply the record's obligation, then write over it. */
            let base = b;
            const o = before.obligations.get(id);
            if (o && !after.obligations.has(id) && a.rev === b.rev + 2) {
                changeApplies(id, o.writer, b, bArch);
                base = { rev: b.rev + 1, writer: o.writer };
            }
            /* Archive, Duplicate and a read apply the entries other pages left, in order, in one transaction. */
            const committer = job.page && job.page.model ? job.page.model.pageId : undefined;
            if (a.writer.page !== committer && a.rev > base.rev + 1) {
                const c = changes.get(a.writer.page + ':' + a.writer.seq);
                check('a replay writes only changes pages left', !!c && c.archives === bArch, id);
                if (c) check('a replayed change keeps its own layout', titleOf(ar) === c.title, titleOf(ar) + ' != ' + c.title);
                return;
            }
            check('a layout write is the next revision', a.rev === base.rev + 1, b.rev + ' -> ' + a.rev);
            const c = changeApplies(id, a.writer, base, bArch);
            if (c) check('a change writes its own layout', titleOf(ar) === c.title, titleOf(ar) + ' != ' + c.title);
            if (c && base === b && !ar.locked) {
                const owed = o && o.writer.page === a.writer.page && o.writer.seq === a.writer.seq ? o.start : c.start;
                const start = owed || br.start || br.workspace;
                check('a change keeps the layout of the last opening', model.samePanes(ar.start || ar.workspace, start), id);
            }
            if (!c) check('Save and Update never unarchive', !ar.archived && aArch === bArch);
        });
        after.obligations.forEach(function (o, id) {
            if (o === before.obligations.get(id)) return;
            const c = changes.get(o.writer.page + ':' + o.writer.seq);
            const earlier = before.obligations.get(id);
            const start = (c && c.start) || (earlier && earlier.archives === o.archives && earlier.start);
            check('an obligation keeps the layout of the last opening', same(o.start, start || undefined), id);
            check('an obligation is stored only for a damaged record', after.records.has(id) && !parse(after.records.get(id)), id);
        });
    };

    /** Checks the change `writer` names against the record it replaced; null for Save and Update, which write unconditionally. */
    function changeApplies(id, writer, b, archives) {
        const c = changes.get(writer.page + ':' + writer.seq);
        if (!c) return null;
        check('a change lands only under its own archive count', c.archives === archives, c.archives + ' vs ' + archives);
        const seen = b.writer.page === c.page ? b.writer.seq < c.seq : b.rev === c.base;
        check('a change never replaces a save its page did not see', seen, id + ' base ' + c.base + ' rev ' + b.rev + ' writer ' + b.writer.page + ':' + b.writer.seq + ' change ' + c.page + ':' + c.seq);
        return c;
    }

    function trace(ctx, event) {
        if (process.env.PRKS_MODEL_TRACE) console.log('      ' + ctx.model.name + ' ' + event.type + ' ' + event.id + ' seq ' + event.seq + (event.layout ? ' ' + event.layout.tabs[0].title + ' base ' + event.base + (event.staged ? '' : ' unstaged') : ' ' + event.outcome + (event.replay ? ' by replay' : '')));
        if (event.type === 'decided') {
            const c = changes.get(event.page + ':' + event.seq);
            if (c) c.outcomes = (c.outcomes || []).concat(event.outcome + (event.replay ? ' by replay' : ''));
            return;
        }
        if (event.type !== 'change') return;
        events += 1;
        const c = Object.assign({ title: event.layout.tabs[0].title, at: events }, event);
        changes.set(event.page + ':' + event.seq, c);
        ctx.model.pageId = event.page;
        ctx.model.last.set(event.id, c);
        wrote(event.id, ctx.model);
    }

    /* ---- Pages ---- */
    function openPage() {
        const p = { name: 'P' + pages.length, alive: true, busy: null, ops: [], last: new Map() };
        const ctx = env.loadPage({ storage: storage, db: db, bus: bus, now: () => clock.now, snapshot: (c) => c.live, trace: trace, globals: { addEventListener: (type, fn) => { p['on' + type] = fn; } } });
        ctx.model = p;
        p.ctx = ctx;
        const restored = ctx.prksLoadWorkspaceSnapshot();
        ctx.live = restored ? Object.assign({}, restored) : layout('start-' + pages.length);
        track(p, 'start', ctx.prksWorkspacePersistenceReady());
        pages.push(p);
        return p;
    }

    /** Every API call settles: true, false or a result, never a rejection. */
    function track(p, label, promise) {
        const entry = { label: label, done: false };
        p.ops.push(entry);
        entry.promise = Promise.resolve(promise).then(
            (value) => {
                entry.done = true;
                entry.value = value;
                if (process.env.PRKS_MODEL_TRACE) console.log('      ' + p.name + ' ' + label + ' -> ' + JSON.stringify(value));
                return value;
            },
            (e) => {
                entry.done = true;
                check(label + ' never rejects', false, String(e && e.stack));
            }
        );
        return entry;
    }

    const alive = () => pages.filter((p) => p.alive);
    const ids = () => Array.from(db.stores.records.keys());
    const liveIds = () => ids().filter((id) => {
        const r = parse(db.stores.records.get(id));
        return r && !r.archived;
    });

    function edit(p) {
        titles += 1;
        p.ctx.live = layout('t' + titles, 'tab-' + (1 + (titles % 3)), pick(['#/people', '#/recent', '#/tags']));
        p.ctx.prksScheduleWorkspacePersistence(p.ctx.live);
        return track(p, 'flush', p.ctx.prksFlushWorkspacePersistence());
    }

    /** Save and Update write the layout open when they start; a change staged later is newer. */
    function explicit(p) {
        events += 1;
        return { title: p.ctx.live.tabs[0].title, at: events, staged: true };
    }

    function saved(p, id, taken) {
        wrote(id, p);
        const last = p.last.get(id);
        const r = parse(damaged.get(id) || db.stores.records.get(id));
        if (r && (!last || last.at < taken.at)) p.last.set(id, Object.assign({ archives: r.archives || 0 }, taken));
    }

    /** A dialog operation: at most one per page at a time, as the dialog is modal. */
    function dialog(p, label, fn) {
        if (p.busy && !p.busy.done) return null;
        if (process.env.PRKS_MODEL_TRACE) console.log('      ' + p.name + ' ' + label + ' starts');
        p.busy = track(p, label, fn());
        return p.busy;
    }

    const OPS = {
        edit: (p) => edit(p),
        /* Save and Update take the open layout, as the dialog does. */
        save: (p) => dialog(p, 'save', async () => {
            titles += 1;
            const taken = explicit(p);
            const r = await p.ctx.prksSaveNamedWorkspace('W' + titles, p.ctx.live);
            if (r.ok) saved(p, r.workspace.id, taken);
            return r;
        }),
        update: (p) => {
            const id = pick(ids());
            if (!id) return null;
            return dialog(p, 'update', async () => {
                wrote(id, p);
                const taken = explicit(p);
                const r = await p.ctx.prksSaveNamedWorkspace('', p.ctx.live, { id: id });
                if (r.ok) saved(p, id, taken);
                return r;
            });
        },
        rename: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'rename', () => p.ctx.prksRenameNamedWorkspace(id, 'R' + Math.floor(rand() * 1e6)));
        },
        duplicate: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'duplicate', async () => {
                const r = await p.ctx.prksDuplicateNamedWorkspace(id, 'D' + Math.floor(rand() * 1e6));
                if (r.ok) wrote(r.workspace.id, p);
                return r;
            });
        },
        archive: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'archive', () => p.ctx.prksSetNamedWorkspaceArchived(id, true));
        },
        restore: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'restore', () => p.ctx.prksSetNamedWorkspaceArchived(id, false));
        },
        lock: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'lock', () => p.ctx.prksSetNamedWorkspaceLocked(id, true));
        },
        unlock: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'unlock', () => p.ctx.prksSetNamedWorkspaceLocked(id, false));
        },
        delete: (p) => {
            const id = pick(ids());
            return id && dialog(p, 'delete', () => p.ctx.prksDeleteNamedWorkspace(id));
        },
        /* Opening: settle, read, unlink, take the stored layout with fresh tab ids, link; or return on a cancel. */
        open: (p) => {
            const id = pick(liveIds());
            return id && dialog(p, 'open', async () => {
                if (!(await p.ctx.prksSettleNamedWorkspace(id))) return false;
                const record = await p.ctx.prksReadNamedWorkspace(id);
                if (!record || record.archived) return false;
                const before = p.ctx.prksActiveNamedWorkspaceId();
                const left = JSON.stringify(p.ctx.live);
                if (!(await p.ctx.prksSetActiveNamedWorkspace(null))) return false;
                const staged = before && p.ctx.model.last.get(before);
                await tick();
                if (chance(0.25)) {
                    const relinked = await p.ctx.prksSetActiveNamedWorkspace(before, { restore: true });
                    if (before && JSON.stringify(p.ctx.live) === left) check('a cancelled switch with an unchanged layout stages nothing', p.ctx.model.last.get(before) === staged, before);
                    return relinked;
                }
                titles += 1;
                p.ctx.live = Object.assign({}, record.workspace, {
                    tabs: record.workspace.tabs.map((t) => Object.assign({}, t, { id: 'tab-o' + titles })),
                    mainTabId: 'tab-o' + titles,
                });
                return p.ctx.prksSetActiveNamedWorkspace(id, chance(0.5) ? { revision: record.revision, archives: record.archives || 0 } : undefined);
            });
        },
        unlink: (p) => dialog(p, 'unlink', () => p.ctx.prksSetActiveNamedWorkspace(null)),
    };

    function setFaults() {
        const kinds = ['unsaved', 'autosave', 'active', 'remove', 'all'];
        const kind = pick(kinds);
        const p = chance(0.5) ? pick(alive()) : null;
        const fail = function (op, key) {
            if (kind === 'remove') return op === 'remove';
            if (op !== 'set') return false;
            if (kind === 'all') return true;
            if (kind === 'unsaved') return key.indexOf(UNSAVED) === 0;
            if (kind === 'autosave') return key === AUTOSAVE;
            return key === ACTIVE;
        };
        if (p) p.ctx.storage.fail = fail;
        else storage.fail = fail;
        return 'fault ' + kind + (p ? ' ' + p.name : '');
    }

    function heal() {
        storage.fail = null;
        pages.forEach((p) => {
            p.ctx.storage.fail = null;
        });
        db.abort = null;
    }

    openPage();
    openPage();
    if (chance(0.5)) openPage();

    /* ---- The schedule ---- */
    for (let step = 0; step < steps; step++) {
        const roll = rand();
        let what = '';
        const waiting = db.waiting();
        if (roll < 0.34 && waiting.length) {
            const p = pick(waiting);
            what = 'tx ' + p.model.name;
            await db.runNext(p);
        } else if (roll < 0.42 && bus.pending.length) {
            what = 'deliver';
            bus.deliverNext(Math.floor(rand() * bus.pending.length));
        } else if (roll < 0.78) {
            const p = pick(alive());
            if (p) {
                const name = pick(['edit', 'edit', 'edit', 'save', 'update', 'rename', 'duplicate', 'archive', 'archive', 'restore', 'lock', 'unlock', 'unlock', 'delete', 'open', 'open', 'unlink']);
                what = name + ' ' + p.name;
                OPS[name](p);
            }
        } else if (roll < 0.83) {
            if (db.abort) {
                db.abort = null;
                what = 'aborts off';
            } else {
                const target = chance(0.5) ? pick(alive()) : null;
                db.abort = (job) => (!target || job.page === target.ctx) && chance(0.7);
                what = 'aborts on' + (target ? ' ' + target.name : '');
            }
        } else if (roll < 0.88) {
            if (storage.fail || pages.some((p) => p.ctx.storage.fail)) {
                heal();
                what = 'faults off';
            } else {
                what = setFaults();
            }
        } else if (roll < 0.92) {
            const p = pick(alive());
            if (p && alive().length > 1) {
                const hide = chance(0.6);
                const keep = chance(0.4);
                if (hide && p.onpagehide) p.onpagehide();
                p.ctx.closePage(keep);
                p.alive = false;
                /* A Save or Update cut off by the close may still commit, unseen by this model. */
                p.cutOff = !!p.busy && !p.busy.done;
                what = 'close ' + p.name + (hide ? ' after pagehide' : '') + (keep ? ' keeping its transactions' : '');
            }
        } else if (roll < 0.95) {
            if (pages.length < 6) {
                const p = openPage();
                what = 'open page ' + p.name;
            }
        } else if (roll < 0.97) {
            const id = pick(ids().filter((x) => !damaged.has(x) && parse(db.stores.records.get(x))));
            if (id) {
                damaged.set(id, db.stores.records.get(id));
                db.stores.records.set(id, Object.assign({}, db.stores.records.get(id), { record: '{broken' }));
                what = 'damage ' + id;
            }
        } else if (roll < 0.98) {
            const id = pick(Array.from(damaged.keys()));
            if (id && db.stores.records.has(id)) {
                db.stores.records.set(id, damaged.get(id));
                damaged.delete(id);
                what = 'repair ' + id;
            }
        } else {
            clock.now += pick([-5000, 0, 0, 1, 1000]);
            what = 'clock ' + clock.now;
        }
        await tick();
        if (what) {
            log.push(what);
            if (process.env.PRKS_MODEL_TRACE) console.log('  ' + seed + ':' + log.length + ' ' + what);
        }
    }

    /* ---- Recovery: faults stop, every queued transaction and message runs, damaged records are repaired. ---- */
    heal();
    damaged.forEach((row, id) => {
        if (db.stores.records.has(id)) db.stores.records.set(id, row);
    });
    damaged.clear();
    async function drain() {
        for (let i = 0; i < 2000; i++) {
            await tick();
            if (db.queue.length) await db.runNext();
            else if (bus.pending.length) bus.deliverNext();
            else return;
        }
        check('transactions and messages drain', false);
    }
    await drain();
    for (const p of alive()) {
        const flushed = track(p, 'recovery flush', p.ctx.prksFlushWorkspacePersistence());
        await drain();
        await flushed.promise;
        check('a page flushes once faults stop', flushed.value === true, p.name);
    }
    const fresh = openPage();
    await drain();
    for (const p of pages) {
        for (const op of p.ops) {
            if (op.done || !p.alive) continue;
            await drain();
            check('every operation of a live page finishes', op.done, p.name + ' ' + op.label);
        }
    }
    for (const id of ids()) {
        if (!parse(db.stores.records.get(id))) continue;
        const s = track(fresh, 'settle', fresh.ctx.prksSettleNamedWorkspace(id));
        await drain();
        await s.promise;
        check('every workspace settles once faults stop', s.value === true, id);
    }
    check('no obligation is left once records read', db.stores.obligations.size === 0 || Array.from(db.stores.obligations.keys()).every((id) => !parse(db.stores.records.get(id))));
    check('no write-ahead entry is left', Object.keys(storage.data).every((k) => k.indexOf(UNSAVED) !== 0), Object.keys(storage.data).filter((k) => k.indexOf(UNSAVED) === 0).join(','));

    /* A change of a page that alone writes a workspace is never lost: it reached the record, or the page moved on. */
    function soleWriter(id, p) {
        const set = writers.get(id);
        return !!set && set.size === 1 && set.has(p);
    }
    for (const p of pages) {
        p.last.forEach(function (c, id) {
            const r = parse(db.stores.records.get(id));
            if (!r || r.archived || (r.archives || 0) !== c.archives || everLocked.has(id) || !soleWriter(id, p)) return;
            if (p.alive && p.ctx.prksActiveNamedWorkspaceId() !== id) return;
            if (!p.alive && (!c.staged || p.cutOff)) return;
            check('the last change of a sole writer is kept', titleOf(r) === c.title, id + ' ' + p.name + ' ' + titleOf(r) + ' != ' + c.title + ' seq ' + c.seq + ' ' + (c.outcomes || []).join(','));
        });
    }

    /*
     * Every live page can still save into its workspace, and leave it. A page that never heard of a write (a closed
     * page's commit announces nothing) learns it from its next change: that change is dropped, or ends the link.
     */
    for (const p of alive()) {
        const id = p.ctx.prksActiveNamedWorkspaceId();
        for (let attempt = 0; id && attempt < 2; attempt++) {
            const e = edit(p);
            await drain();
            await e.promise;
            const c = p.last.get(id);
            const r = parse(db.stores.records.get(id));
            if (!r || r.archived) {
                check('a change to an archived or deleted workspace ends the link', p.ctx.prksActiveNamedWorkspaceId() === null, p.name + ' ' + id);
                break;
            }
            if (r.locked) {
                check('a locked workspace stays open and takes no change', p.ctx.prksActiveNamedWorkspaceId() === id && titleOf(r) !== p.ctx.live.tabs[0].title, p.name);
                break;
            }
            if (attempt === 0 && c && c.outcomes && c.outcomes[c.outcomes.length - 1] === 'stale') continue;
            check('a linked page saves after recovery', titleOf(r) === p.ctx.live.tabs[0].title, p.name);
            break;
        }
        const leave = track(p, 'leave', p.ctx.prksSetActiveNamedWorkspace(null));
        await drain();
        await leave.promise;
        check('a page may leave once faults stop', leave.value === true, p.name);
    }
}

function setting(name, fallback, min) {
    const raw = process.env[name];
    const value = raw === undefined || raw === '' ? fallback : Number(raw);
    if (!Number.isSafeInteger(value) || value < min) {
        console.error(name + ' must be an integer of at least ' + min + ', got ' + JSON.stringify(raw));
        process.exit(2);
    }
    return value;
}

async function main() {
    const SEQUENCES = setting('PRKS_MODEL_SEQUENCES', 300, 1);
    const STEPS = setting('PRKS_MODEL_STEPS', 120, 1);
    const FIRST = setting('PRKS_MODEL_SEED', 1, 0);
    if (SEQUENCES - 1 > Number.MAX_SAFE_INTEGER - FIRST) {
        console.error('PRKS_MODEL_SEED + PRKS_MODEL_SEQUENCES must stay within ' + Number.MAX_SAFE_INTEGER);
        process.exit(2);
    }
    for (let s = FIRST; s < FIRST + SEQUENCES; s++) await runSequence(s, STEPS);
    failures.forEach((f) => console.log('FAIL  ' + f));
    console.log(passed + ' passed, ' + failed + ' failed (' + SEQUENCES + ' sequences of ' + STEPS + ' steps)');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
