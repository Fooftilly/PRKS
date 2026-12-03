#!/usr/bin/env node
'use strict';

/*
 * Model-based test of named workspace persistence. Several pages share one storage,
 * random operations run with random write failures, and a reference model checks the
 * persistence invariants after every step and once storage recovers.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const rootDir = path.resolve(__dirname, '../..');
require(path.join(rootDir, 'frontend/js/navigation.js'));
const model = require(path.join(rootDir, 'frontend/js/workspace-model.js'));
const source = fs.readFileSync(path.join(rootDir, 'frontend/js/workspace-persistence.js'), 'utf8');

const AUTOSAVE = 'prks.workspace.v1';
const ACTIVE = 'prks.workspace.active.v1';
const NAMED = 'prks.workspace.named.v1:';
const PENDING = 'prks.workspace.pending.v1:';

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

function layout(title) {
    return {
        tabs: [{ id: 'tab-1', route: '#/people', title: title }],
        mainTabId: 'tab-1',
        secondaryTree: null,
        mode: 'stacked',
        mainSplitRatio: 0.58,
    };
}

function runSequence(seed, steps) {
    const rand = mulberry32(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const chance = (p) => rand() < p;
    const data = Object.create(null);
    /* Write failures for every page, and for single pages. */
    const KINDS = ['named', 'pending', 'autosave', 'active', 'remove'];
    const noFaults = () => ({ named: false, pending: false, autosave: false, active: false, remove: false });
    const faults = noFaults();
    /* The clock advances on every read, or only by explicit steps, and it may go back. */
    const clock = { now: 1700000000000, auto: rand() < 0.5 };
    const log = [];

    function storageFor(own) {
        const on = (kind) => faults[kind] || own[kind];
        return {
            getItem: (k) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
            setItem(k, v) {
                const fail = (on('named') && k.indexOf(NAMED) === 0) ||
                    (on('pending') && k.indexOf(PENDING) === 0) ||
                    (on('autosave') && k === AUTOSAVE) ||
                    (on('active') && k === ACTIVE);
                if (fail) throw new Error('quota');
                data[k] = String(v);
            },
            removeItem(k) {
                if (on('remove')) throw new Error('denied');
                delete data[k];
            },
            get length() {
                return Object.keys(data).length;
            },
            key: (i) => Object.keys(data)[i] || null,
        };
    }

    function makePage(own) {
        const ctx = {
            localStorage: storageFor(own),
            prksWorkspaceModel: model,
            setTimeout: setTimeout,
            clearTimeout: clearTimeout,
            console: { warn: function () {} },
            crypto: globalThis.crypto,
            prksParseRoute: globalThis.prksParseRoute,
            prksRouteSupportsTile: globalThis.prksRouteSupportsTile,
            Date: { now: () => (clock.auto ? (clock.now += 1) : clock.now) },
        };
        ctx.window = ctx;
        vm.runInNewContext(source, ctx);
        return ctx;
    }

    let titles = 0;
    const next = () => 'L' + (++titles);

    /* Model. */
    const pages = [];
    const ws = Object.create(null);
    function title(id) {
        const text = data[NAMED + id];
        try {
            return JSON.parse(text).workspace.tabs[0].title;
        } catch (_e) {
            return null;
        }
    }
    /**
     * The stored record and obligation as attempts: time and title. Equal times tell equal layouts apart;
     * pages that could not see each other may store different layouts under one time.
     */
    function storedAts(id) {
        const read = (text, field) => {
            try {
                const value = JSON.parse(text);
                return { at: value[field], title: value.workspace.tabs[0].title };
            } catch (_e) {
                return null;
            }
        };
        const w = ws[id];
        return {
            record: read(w && w.damaged ? w.damaged : data[NAMED + id], 'savedAt'),
            pending: read(data[PENDING + id], 'at'),
            hint: hint(w),
        };
    }
    function layoutTag(text) {
        let hash = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            hash ^= text.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        return text.length + ':' + (hash >>> 0).toString(16);
    }
    /** The autosave the stored link vouches for, as an attempt on workspace `w`. */
    function hint(w) {
        try {
            const value = JSON.parse(data[ACTIVE]);
            const text = data[AUTOSAVE];
            if (!w || value.id !== w.id || !(value.at > 0) || (value.archives || 0) !== w.gen || value.layout !== layoutTag(text)) return null;
            return { at: value.at, title: JSON.parse(text).tabs[0].title };
        } catch (_e) {
            return null;
        }
    }
    const sameAttempt = (x, y) => (x && y ? x.at === y.at && x.title === y.title : x === y);
    const isAttempt = (a, s) => !!s && a.at === s.at && a.title === s.title;
    /** Attempts of `w` stored before an operation, or written by it; `own` adds the acting page's attempts. */
    function storedBy(w, before, own) {
        const after = storedAts(w.id);
        const kinds = ['record', 'pending', 'hint'];
        const fresh = kinds.filter((k) => after[k] && !sameAttempt(after[k], before[k])).map((k) => after[k]);
        return (a) => a.page === own || (a.at !== null && kinds.some((k) => isAttempt(a, before[k]))) ||
            fresh.some((f) => f.title === a.title && (a.at === null || a.at === f.at));
    }
    /** The time of the newest attempt storage still holds for `w`: no step may lose it while `w` stays live. */
    function durableAt(w) {
        const s = storedAts(w.id);
        let pendingGen = null;
        try {
            pendingGen = JSON.parse(data[PENDING + w.id]).archives || 0;
        } catch (_e) {}
        return Math.max(s.record ? s.record.at : 0, s.pending && pendingGen === w.gen ? s.pending.at : 0, s.hint ? s.hint.at : 0);
    }
    function pendingTitle(id) {
        try {
            return JSON.parse(data[PENDING + id]).workspace.tabs[0].title;
        } catch (_e) {
            return null;
        }
    }
    function check(name, ok, detail) {
        if (ok) {
            passed += 1;
            return;
        }
        failed += 1; if (process.env.PRKS_MODEL_DUMP) console.log(name, JSON.stringify(Object.values(ws).map((w) => [w.id.slice(3,6), w.base, w.attempts.map((a) => [a.title, a.seq, a.at, pages.indexOf(a.page), a.sees.map((b) => b.seq)])])));
        if (failures.length < 20) failures.push('seed ' + seed + ': ' + name + (detail ? ' ' + detail : '') + '\n    ' + log.slice(-12).join('\n    '));
    }
    function live(w) {
        return w && !w.deleted && !w.archived;
    }
    /**
     * The layouts the workspace may hold now: each attempt of its generation that no later attempt saw, else its base.
     * Attempts on pages that could not see each other are concurrent; any one of them may win.
     */
    function openAttempts(w, onlyFrom) {
        const known = w.attempts.filter((a) => !onlyFrom || onlyFrom(a));
        return known.filter((a) => !known.some((b) => b !== a && b.sees.includes(a)));
    }
    function expected(w, onlyFrom) {
        const open = openAttempts(w, onlyFrom);
        if (!open.length) return [w.base];
        return open.map((a) => a.title).concat(open.filter((a) => a.blind).map((a) => a.blind));
    }
    const holds = (w, want) => want.includes(title(w.id));
    let seq = 0;

    for (let i = 0; i < 3; i++) {
        const own = noFaults();
        const ctx = makePage(own);
        ctx.prksLoadWorkspaceSnapshot();
        const page = { ctx: ctx, own: own, live: layout(next()), link: null, aside: null, switching: null, seen: [] };
        ctx.prksWorkspaceSnapshot = function () { return page.live; };
        pages.push(page);
    }

    /** A new page links a damaged workspace under the stored link's archive count; a repair checks it. */
    function staleOnStart(page) {
        const w = page.link && ws[page.link];
        let archives = 0;
        try {
            archives = JSON.parse(data[ACTIVE]).archives || 0;
        } catch (_e) {}
        page.staleGen = w && w.damaged && archives !== w.gen ? archives : undefined;
    }
    function failing(page, kind) {
        return faults[kind] || page.own[kind];
    }
    function healthy() {
        return !KINDS.some((k) => faults[k] || pages.some((p) => p.own[k]));
    }
    /** `before` is what was stored when the page made the attempt; one stored once and since overwritten is not seen. */
    function attempt(page, w, before) {
        /* A damaged record shows its page nothing. */
        const now = w.damaged ? Object.assign({}, before, { record: null }) : before;
        const sees = w.attempts.filter((a) => a.page === page || ['record', 'pending', 'hint'].some((k) => isAttempt(a, now[k])));
        /* Blind to a damaged record's time, the attempt may be older than the layout it holds once repaired. */
        const blind = w.damaged && before.record ? before.record.title : null;
        w.attempts.push({ title: page.live.tabs[0].title, seq: ++seq, page: page, storable: !failing(page, 'pending'), at: null, sees: sees, blind: blind });
    }

    function edit(page, title) {
        const linkedTo = page.link && ws[page.link];
        const before = linkedTo && storedAts(linkedTo.id);
        page.live = layout(title || next());
        page.seen.push(page.live.tabs[0].title);
        page.ctx.prksScheduleWorkspacePersistence(page.live);
        page.ctx.prksFlushWorkspacePersistence();
        const w = page.link && ws[page.link];
        if (live(w)) attempt(page, w, w === linkedTo ? before : storedAts(w.id));
    }

    function endWorkspace(w) {
        pages.forEach(function (p) {
            if (p.link === w.id) p.link = null;
        });
    }

    const ops = {
        edit: edit,
        revert(page) {
            /* Returning to an earlier layout of this page is a change like any other. */
            const title = pick(page.seen.slice(-4, -1));
            if (title && title !== page.live.tabs[0].title) edit(page, title);
        },
        flush(page) {
            page.ctx.prksFlushWorkspacePersistence();
        },
        save(page) {
            const result = page.ctx.prksSaveNamedWorkspace('W' + (Object.keys(ws).length + 1) + '-' + seed, page.live);
            if (!result.ok) return;
            const w = { id: result.workspace.id, base: page.live.tabs[0].title, attempts: [], gen: 0 };
            ws[w.id] = w;
            page.link = w.id;
            page.staleGen = undefined;
            check('a new workspace holds the saved layout', title(w.id) === w.base);
        },
        update(page) {
            const w = pick(Object.values(ws).filter((x) => !x.deleted && !x.damaged));
            if (!w) return;
            const before = storedAts(w.id);
            const result = page.ctx.prksSaveNamedWorkspace('', page.live, { id: w.id });
            if (w.archived) {
                check('update refuses an archived workspace', !result.ok && result.error === 'archived', JSON.stringify(result));
                return;
            }
            if (!result.ok) return;
            attempt(page, w, before);
            page.link = w.id;
            page.staleGen = undefined;
            check('update writes the layout', title(w.id) === page.live.tabs[0].title);
        },
        beginSwitch(page) {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged && x.id !== page.link));
            if (!w) return;
            const ats = storedAts(w.id);
            if (!page.ctx.prksSettleNamedWorkspace(w.id)) return;
            /* Only a change another page could not store at all is missing. */
            const want = expected(w, storedBy(w, ats, null));
            check('opening reads the newest stored layout', holds(w, want), title(w.id) + ' != ' + want);
            const record = page.ctx.prksReadNamedWorkspace(w.id);
            if (!page.ctx.prksSetActiveNamedWorkspace(null)) return;
            const prev = page.link && ws[page.link];
            page.aside = prev ? { w: prev, gen: page.staleGen !== undefined ? page.staleGen : prev.gen } : null;
            page.link = null;
            page.switching = { w: w, layout: record.workspace };
        },
        endSwitch(page) {
            const s = page.switching;
            page.switching = null;
            /* As the switch does: a workspace saved, archived or damaged meanwhile is not committed. */
            const commit = chance(0.6) && live(s.w) && !s.w.damaged && title(s.w.id) === s.layout.tabs[0].title;
            if (commit) {
                page.live = JSON.parse(JSON.stringify(s.layout));
                page.ctx.prksSetActiveNamedWorkspace(s.w.id);
                page.link = s.w.id;
                page.staleGen = undefined;
            } else {
                const aside = page.aside;
                page.ctx.prksSetActiveNamedWorkspace(aside ? aside.w.id : null, { restore: true });
                /* A damaged record cannot show its archive count, so the link stays until it reads again. */
                const holds = aside && !aside.w.deleted && !aside.w.archived && (aside.w.gen === aside.gen || !!aside.w.damaged);
                page.link = holds ? aside.w.id : null;
                page.staleGen = holds && aside.w.gen !== aside.gen ? aside.gen : undefined;
            }
            page.aside = null;
        },
        archive(page, target) {
            const w = target || pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            const ats = storedAts(w.id);
            const result = page.ctx.prksSetNamedWorkspaceArchived(w.id, true);
            if (!result.ok) return;
            /* Another page's change that reached neither the record nor the stored obligation stays on that page. */
            const want = expected(w, storedBy(w, ats, page));
            check('archiving keeps the newest known layout', holds(w, want), title(w.id) + ' != ' + want);
            w.archived = true;
            w.gen += 1;
            w.base = title(w.id);
            w.attempts = [];
            endWorkspace(w);
        },
        restore(page, target) {
            const w = target || pick(Object.values(ws).filter((x) => !x.deleted && x.archived));
            if (!w) return;
            if (!page.ctx.prksSetNamedWorkspaceArchived(w.id, false).ok) return;
            w.archived = false;
        },
        remove(page) {
            const w = pick(Object.values(ws).filter((x) => !x.deleted && !x.damaged));
            if (!w) return;
            if (!page.ctx.prksDeleteNamedWorkspace(w.id).ok) return;
            w.deleted = true;
            endWorkspace(w);
        },
        rename(page) {
            const w = pick(Object.values(ws).filter((x) => !x.deleted && !x.damaged));
            if (!w) return;
            const before = data[NAMED + w.id];
            if (!page.ctx.prksRenameNamedWorkspace(w.id, 'R' + next() + '-' + seed).ok) return;
            check('rename keeps the layout and save time', JSON.parse(before).savedAt === JSON.parse(data[NAMED + w.id]).savedAt);
        },
        duplicate(page) {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            const ats = storedAts(w.id);
            const result = page.ctx.prksDuplicateNamedWorkspace(w.id, 'D' + next() + '-' + seed);
            if (!result.ok) return;
            const copy = title(result.workspace.id);
            const known = expected(w, storedBy(w, ats, page));
            check('a copy takes the newest known layout', known.includes(copy), copy + ' != ' + known);
            check('the source holds the layout its copy took', title(w.id) === copy, title(w.id) + ' != ' + copy);
            ws[result.workspace.id] = { id: result.workspace.id, base: copy, attempts: [], gen: 0 };
        },
        close(page) {
            /* The page closes: its pagehide flush runs under the current failures, then a new page opens. */
            const ats = Object.create(null);
            Object.values(ws).forEach((w) => {
                ats[w.id] = storedAts(w.id);
            });
            page.ctx.prksFlushWorkspacePersistence();
            Object.assign(page.own, noFaults());
            const ctx = makePage(page.own);
            page.ctx = ctx;
            page.live = ctx.prksLoadWorkspaceSnapshot() || layout(next());
            ctx.prksWorkspaceSnapshot = function () { return page.live; };
            page.link = ctx.prksActiveNamedWorkspaceId();
            staleOnStart(page);
            page.aside = null;
            Object.values(ws).forEach(function (w) {
                /* The new page owes the change its restored layout and link carry, whichever page made it; a damaged record shows no debt. */
                let linkAt = null;
                try {
                    linkAt = JSON.parse(data[ACTIVE]).at;
                } catch (_e) {}
                const restored = w.attempts.filter((a) => a.title === page.live.tabs[0].title);
                const adopted = page.link === w.id && !w.damaged && (restored.find((a) => a.at === linkAt) || restored.filter((a) => a.at === null).pop());
                if (adopted) adopted.page = page;
                const mine = w.attempts.filter((a) => a.page === page);
                const stored = storedBy(w, ats[w.id], null);
                const open = openAttempts(w);
                const newest = w.attempts[w.attempts.length - 1];
                mine.forEach(function (a) {
                    /* The new page relinks a change its stored layout and link still carry. */
                    const reopened = page.link === w.id && page.live.tabs[0].title === a.title;
                    const kept = stored(a) || reopened;
                    /* Only the newest change is checked: an older one may have lost to a concurrent change. */
                    if (!kept && a === newest && open.includes(a) && !a.blind && a.storable && live(w) && !w.damaged) {
                        check('a closed page keeps its stored change', false, w.id + ' ' + a.title);
                    }
                    if (!kept) w.attempts.splice(w.attempts.indexOf(a), 1);
                    else if (!reopened) a.page = null;
                });
            });
        },
        reload(page) {
            if (!healthy()) return;
            page.ctx.prksFlushWorkspacePersistence();
            const ctx = makePage(page.own);
            const restored = ctx.prksLoadWorkspaceSnapshot();
            ctx.prksWorkspaceSnapshot = function () { return page.live; };
            page.ctx = ctx;
            page.live = restored || layout(next());
            const id = ctx.prksActiveNamedWorkspaceId();
            if (id) {
                const w = ws[id];
                const pendingBefore = pendingTitle(id);
                check('a reload links only a live workspace', live(w), id);
                ctx.prksFlushWorkspacePersistence();
                if (live(w) && !w.damaged) {
                    check('a reload never links a layout older than its workspace',
                        title(id) === page.live.tabs[0].title || title(id) === pendingBefore, title(id) + ' != ' + page.live.tabs[0].title);
                }
            }
            page.link = id;
            staleOnStart(page);
        },
        damage() {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            w.damaged = data[NAMED + w.id];
            data[NAMED + w.id] = '{broken';
        },
        repair() {
            const w = pick(Object.values(ws).filter((x) => x.damaged));
            if (!w) return;
            check('a damaged value is never overwritten', data[NAMED + w.id] === '{broken');
            data[NAMED + w.id] = w.damaged;
            w.damaged = null;
            pages.forEach(function (p) {
                if (p.link === w.id && p.staleGen !== undefined) p.link = null;
            });
        },
        fault(page) {
            const kind = pick(KINDS);
            if (chance(0.5)) faults[kind] = !faults[kind];
            else page.own[kind] = !page.own[kind];
        },
        heal() {
            Object.assign(faults, noFaults());
            pages.forEach((p) => Object.assign(p.own, noFaults()));
        },
        tick() {
            clock.now += pick([0, 1, 1, 5]);
        },
        rewind() {
            clock.now -= pick([1, 50, 100000]);
        },
        archiveRestore(page) {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            ops.archive(page, w);
            if (w.archived) ops.restore(page, w);
        },
    };

    const weights = [
        ['edit', 30], ['revert', 8], ['flush', 6], ['save', 6], ['update', 6], ['beginSwitch', 8], ['archive', 5], ['restore', 4],
        ['remove', 2], ['rename', 3], ['duplicate', 3], ['reload', 4], ['close', 3], ['damage', 2], ['repair', 3],
        ['fault', 12], ['heal', 4], ['archiveRestore', 4], ['tick', 6], ['rewind', 2],
    ];
    const total = weights.reduce((n, w) => n + w[1], 0);
    function chooseOp() {
        let r = rand() * total;
        for (const [name, weight] of weights) {
            r -= weight;
            if (r < 0) return name;
        }
        return 'edit';
    }

    for (let step = 0; step < steps; step++) {
        const page = pick(pages);
        let name = chooseOp();
        const pagePinned = !['fault', 'heal', 'damage', 'repair', 'tick', 'rewind'].includes(name);
        if (pagePinned && page.switching) name = 'endSwitch';
        log.push(step + ' ' + name + ' p' + pages.indexOf(page) + ' faults=' + KINDS.filter((k) => faults[k]).join('+') +
            ' own=' + pages.map((p) => KINDS.filter((k) => p.own[k]).join('+')).join('|'));
        const before = Object.create(null);
        const atsBefore = Object.create(null);
        const seqBefore = seq;
        const durableBefore = Object.create(null);
        Object.values(ws).forEach((w) => {
            if (w.damaged) before[w.id] = data[NAMED + w.id];
            atsBefore[w.id] = storedAts(w.id);
            if (live(w)) durableBefore[w.id] = durableAt(w);
        });
        ops[name](page);
        Object.values(ws).forEach((w) => {
            if (live(w) && durableBefore[w.id] !== undefined && !['archive', 'archiveRestore'].includes(name)) {
                check('a stored change is never lost', durableAt(w) >= durableBefore[w.id], w.id + ' ' + durableAt(w) + ' < ' + durableBefore[w.id]);
            }
        });
        Object.values(ws).forEach(function (w) {
            const was = atsBefore[w.id] || { record: null, pending: null };
            const now = storedAts(w.id);
            const fresh = [];
            if (!sameAttempt(now.record, was.record) && now.record && !w.damaged && name !== 'repair') fresh.push([now.record.at, title(w.id), was.record, true]);
            if (!sameAttempt(now.pending, was.pending) && now.pending) fresh.push([now.pending.at, pendingTitle(w.id)]);
            if (!sameAttempt(now.hint, was.hint) && now.hint) fresh.push([now.hint.at, now.hint.title]);
            /* A change back to the layout the record holds is not written, unless the page owes a newer one. */
            w.attempts.forEach(function (a) {
                const owes = now.pending || (now.hint && now.record && now.hint.at > now.record.at) ||
                    w.attempts.some((b) => b !== a && b.page === a.page && (b.at === null || (now.record && b.at > now.record.at)));
                if (a.seq > seqBefore && a.at === null && !w.damaged && !owes && sameAttempt(now.record, was.record) && now.record && title(w.id) === a.title) a.at = now.record.at;
            });
            fresh.forEach(function ([at, stored, replaced, isRecord]) {
                /* An attempt stored again under its own time is that attempt, not a later one with the same layout. */
                const a = w.attempts.find((x) => x.title === stored && x.at === at) ||
                    w.attempts.filter((x) => x.title === stored && x.at === null).pop();
                if (!a) return;
                a.at = at;
                /* A record write is ordered after the attempt it replaced and every earlier stored attempt. */
                w.attempts.forEach((b) => {
                    const older = isAttempt(b, replaced) ||
                        (isRecord && b.at !== null && b.at < at && ['pending', 'hint'].some((k) => isAttempt(b, was[k])));
                    if (b !== a && older && !a.sees.includes(b)) a.sees.push(b);
                });
            });
        });
        if (process.env.PRKS_MODEL_TRACE) {
            console.log(log[log.length - 1] + '\n      links=' + pages.map((p) => p.link).join(',') +
                ' records=' + Object.values(ws).map((w) => w.id.slice(3, 6) + ':' + title(w.id) + '/' + pendingTitle(w.id) +
                (w.archived ? 'A' : '') + (w.deleted ? 'D' : '') + ' exp=' + expected(w)).join(' '));
        }
        Object.values(ws).forEach((w) => {
            if (w.damaged && before[w.id] !== undefined) check('a damaged value is never overwritten', data[NAMED + w.id] === before[w.id]);
            const savedAt = data[NAMED + w.id] && w.lastSavedAt !== undefined && !w.damaged ? JSON.parse(data[NAMED + w.id]).savedAt : null;
            if (savedAt !== null) check('a save time never goes back', savedAt >= w.lastSavedAt, savedAt + ' < ' + w.lastSavedAt);
            if (data[NAMED + w.id] && !w.damaged) w.lastSavedAt = JSON.parse(data[NAMED + w.id]).savedAt;
        });
        pages.forEach(function (p, i) {
            const got = p.ctx.prksActiveNamedWorkspaceId();
            check('page ' + i + ' links what the model expects', got === p.link, got + ' != ' + p.link);
            if (got !== p.link) p.staleGen = undefined;
            p.link = got;
            const w = got && ws[got];
            if (w) check('no page stays linked to an archived or deleted workspace', live(w));
        });
    }

    /* Storage recovers: every page retries, every workspace settles, and each holds its newest layout. */
    ops.heal();
    pages.forEach(function (p) {
        if (p.switching) ops.endSwitch(p);
    });
    Object.values(ws).forEach(function (w) {
        if (!w.damaged) return;
        check('a damaged value is never overwritten', data[NAMED + w.id] === '{broken');
        data[NAMED + w.id] = w.damaged;
        w.damaged = null;
    });
    pages.forEach((p) => p.ctx.prksFlushWorkspacePersistence());
    Object.values(ws).forEach(function (w) {
        if (!live(w)) return;
        check('the workspace settles once storage recovers', pages[0].ctx.prksSettleNamedWorkspace(w.id));
        check('the workspace holds its newest layout', holds(w, expected(w)), w.id + ' ' + title(w.id) + ' != ' + expected(w));
    });
    pages.forEach(function (p, i) {
        check('page ' + i + ' may leave once storage recovers', p.ctx.prksSetActiveNamedWorkspace(null));
    });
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
const SEQUENCES = setting('PRKS_MODEL_SEQUENCES', 400, 1);
const STEPS = setting('PRKS_MODEL_STEPS', 80, 1);
const FIRST = setting('PRKS_MODEL_SEED', 1, 0);
if (SEQUENCES - 1 > Number.MAX_SAFE_INTEGER - FIRST) {
    console.error('PRKS_MODEL_SEED + PRKS_MODEL_SEQUENCES must stay within ' + Number.MAX_SAFE_INTEGER);
    process.exit(2);
}
for (let s = FIRST; s < FIRST + SEQUENCES; s++) runSequence(s, STEPS);

failures.forEach((f) => console.log('FAIL  ' + f));
console.log(passed + ' passed, ' + failed + ' failed (' + SEQUENCES + ' sequences of ' + STEPS + ' steps)');
process.exit(failed ? 1 : 0);
