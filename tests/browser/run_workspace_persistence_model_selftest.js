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
    const clock = { now: 1700000000000 };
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
            Date: { now: () => (clock.now += 1) },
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
    /** The title the record holds, reading the kept bytes of a damaged record. */
    function storedTitle(w) {
        if (!w.damaged) return title(w.id);
        try {
            return JSON.parse(w.damaged).workspace.tabs[0].title;
        } catch (_e) {
            return null;
        }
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
        failed += 1;
        if (failures.length < 20) failures.push('seed ' + seed + ': ' + name + (detail ? ' ' + detail : '') + '\n    ' + log.slice(-12).join('\n    '));
    }
    function live(w) {
        return w && !w.deleted && !w.archived;
    }
    /** The layout owed to the workspace now: the newest attempt in its generation, else its base. */
    function expected(w, onlyFrom) {
        let best = null;
        w.attempts.forEach(function (a) {
            if (onlyFrom && !onlyFrom(a)) return;
            if (!best || a.seq > best.seq) best = a;
        });
        return best ? best.title : w.base;
    }
    let seq = 0;

    for (let i = 0; i < 3; i++) {
        const own = noFaults();
        const ctx = makePage(own);
        ctx.prksLoadWorkspaceSnapshot();
        const page = { ctx: ctx, own: own, live: layout(next()), link: null, aside: null, switching: null };
        ctx.prksWorkspaceSnapshot = function () { return page.live; };
        pages.push(page);
    }

    function failing(page, kind) {
        return faults[kind] || page.own[kind];
    }
    function healthy() {
        return !KINDS.some((k) => faults[k] || pages.some((p) => p.own[k]));
    }
    function attempt(page, w) {
        /* A change that reached neither the record nor its stored obligation lives only on its page. */
        w.attempts.push({ title: page.live.tabs[0].title, seq: ++seq, page: page, storable: !failing(page, 'pending') });
    }

    function edit(page) {
        page.live = layout(next());
        page.ctx.prksScheduleWorkspacePersistence(page.live);
        page.ctx.prksFlushWorkspacePersistence();
        const w = page.link && ws[page.link];
        if (live(w) && !w.damaged) attempt(page, w);
    }

    function endWorkspace(w) {
        pages.forEach(function (p) {
            if (p.link === w.id) p.link = null;
        });
    }

    const ops = {
        edit: edit,
        flush(page) {
            page.ctx.prksFlushWorkspacePersistence();
        },
        save(page) {
            const result = page.ctx.prksSaveNamedWorkspace('W' + (Object.keys(ws).length + 1) + '-' + seed, page.live);
            if (!result.ok) return;
            const w = { id: result.workspace.id, base: page.live.tabs[0].title, attempts: [], gen: 0 };
            ws[w.id] = w;
            page.link = w.id;
            check('a new workspace holds the saved layout', title(w.id) === w.base);
        },
        update(page) {
            const w = pick(Object.values(ws).filter((x) => !x.deleted && !x.damaged));
            if (!w) return;
            const result = page.ctx.prksSaveNamedWorkspace('', page.live, { id: w.id });
            if (w.archived) {
                check('update refuses an archived workspace', !result.ok && result.error === 'archived', JSON.stringify(result));
                return;
            }
            if (!result.ok) return;
            attempt(page, w);
            page.link = w.id;
            check('update writes the layout', title(w.id) === page.live.tabs[0].title);
        },
        beginSwitch(page) {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged && x.id !== page.link));
            if (!w) return;
            const known = [title(w.id), pendingTitle(w.id)];
            if (!page.ctx.prksSettleNamedWorkspace(w.id)) return;
            /* Only a change another page could not store at all is missing. */
            const want = expected(w, (a) => known.includes(a.title));
            check('opening reads the newest stored layout', title(w.id) === want, title(w.id) + ' != ' + want);
            const record = page.ctx.prksReadNamedWorkspace(w.id);
            if (!page.ctx.prksSetActiveNamedWorkspace(null)) return;
            const prev = page.link && ws[page.link];
            page.aside = prev ? { w: prev, gen: prev.gen } : null;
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
            } else {
                const aside = page.aside;
                page.ctx.prksSetActiveNamedWorkspace(aside ? aside.w.id : null, { restore: true });
                const holds = aside && !aside.w.deleted && !aside.w.archived && aside.w.gen === aside.gen;
                page.link = holds ? aside.w.id : null;
            }
            page.aside = null;
        },
        archive(page, target) {
            const w = target || pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            const before = Object.assign({}, data);
            const result = page.ctx.prksSetNamedWorkspaceArchived(w.id, true);
            if (!result.ok) return;
            /* Another page's change that reached neither the record nor the stored obligation stays on that page. */
            const want = expected(w, function (a) {
                return a.page === page || title(w.id) === a.title ||
                    JSON.parse(before[NAMED + w.id]).workspace.tabs[0].title === a.title || pendingTitleIn(before, w.id) === a.title;
            });
            check('archiving keeps the newest known layout', title(w.id) === want, title(w.id) + ' != ' + want);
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
            const result = page.ctx.prksDuplicateNamedWorkspace(w.id, 'D' + next() + '-' + seed);
            if (!result.ok) return;
            const copy = title(result.workspace.id);
            const known = expected(w, function (a) {
                return a.page === page || title(w.id) === a.title || pendingTitle(w.id) === a.title;
            });
            check('a copy takes the newest known layout', copy === known, copy + ' != ' + known);
            ws[result.workspace.id] = { id: result.workspace.id, base: copy, attempts: [], gen: 0 };
        },
        close(page) {
            /* The page closes: its pagehide flush runs under the current failures, then a new page opens. */
            page.ctx.prksFlushWorkspacePersistence();
            Object.assign(page.own, noFaults());
            const ctx = makePage(page.own);
            page.ctx = ctx;
            page.live = ctx.prksLoadWorkspaceSnapshot() || layout(next());
            ctx.prksWorkspaceSnapshot = function () { return page.live; };
            page.link = ctx.prksActiveNamedWorkspaceId();
            page.aside = null;
            Object.values(ws).forEach(function (w) {
                const mine = w.attempts.filter((a) => a.page === page);
                const newest = w.attempts[w.attempts.length - 1];
                mine.forEach(function (a) {
                    /* The new page relinks a change its stored layout and link still carry. */
                    const reopened = page.link === w.id && page.live.tabs[0].title === a.title;
                    const kept = storedTitle(w) === a.title || pendingTitle(w.id) === a.title || reopened;
                    if (!kept && a === newest && a.storable && live(w) && !w.damaged) {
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
        archiveRestore(page) {
            const w = pick(Object.values(ws).filter((x) => live(x) && !x.damaged));
            if (!w) return;
            ops.archive(page, w);
            if (w.archived) ops.restore(page, w);
        },
    };
    function pendingTitleIn(snapshot, id) {
        try {
            return JSON.parse(snapshot[PENDING + id]).workspace.tabs[0].title;
        } catch (_e) {
            return null;
        }
    }

    const weights = [
        ['edit', 30], ['flush', 6], ['save', 6], ['update', 6], ['beginSwitch', 8], ['archive', 5], ['restore', 4],
        ['remove', 2], ['rename', 3], ['duplicate', 3], ['reload', 4], ['close', 3], ['damage', 2], ['repair', 3],
        ['fault', 12], ['heal', 4], ['archiveRestore', 4],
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
        const pagePinned = !['fault', 'heal', 'damage', 'repair'].includes(name);
        if (pagePinned && page.switching) name = 'endSwitch';
        log.push(step + ' ' + name + ' p' + pages.indexOf(page) + ' faults=' + KINDS.filter((k) => faults[k]).join('+') +
            ' own=' + pages.map((p) => KINDS.filter((k) => p.own[k]).join('+')).join('|'));
        const before = Object.create(null);
        Object.values(ws).forEach((w) => {
            if (w.damaged) before[w.id] = data[NAMED + w.id];
        });
        ops[name](page);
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
        check('the workspace holds its newest layout', title(w.id) === expected(w), w.id + ' ' + title(w.id) + ' != ' + expected(w));
    });
    pages.forEach(function (p, i) {
        check('page ' + i + ' may leave once storage recovers', p.ctx.prksSetActiveNamedWorkspace(null));
    });
}

const SEQUENCES = Number(process.env.PRKS_MODEL_SEQUENCES || 400);
const STEPS = Number(process.env.PRKS_MODEL_STEPS || 80);
const FIRST = Number(process.env.PRKS_MODEL_SEED || 1);
for (let s = FIRST; s < FIRST + SEQUENCES; s++) runSequence(s, STEPS);

failures.forEach((f) => console.log('FAIL  ' + f));
console.log(passed + ' passed, ' + failed + ' failed (' + SEQUENCES + ' sequences of ' + STEPS + ' steps)');
process.exit(failed ? 1 : 0);
