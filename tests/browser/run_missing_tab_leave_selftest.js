#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const appPath = path.resolve(__dirname, '../../frontend/js/app.js');
const app = fs.readFileSync(appPath, 'utf8');
const start = app.indexOf('function prksLeaveDecisionReason');
const end = app.indexOf('async function prksCommitTabRouteRender');
if (start < 0 || end < start) {
    console.log('FAIL  could not slice route leave guards');
    process.exit(1);
}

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

const context = {
    committed: 0,
    prksParseRoute: function (hash) {
        return { name: 'work', canonicalHash: hash, hash: hash };
    },
    prksCommitTabRouteRender: function () {
        context.committed += 1;
        return { committed: true };
    },
};
vm.createContext(context);
context.window = context;
vm.runInContext(app.slice(start, end), context);

async function run() {
    const missing = await vm.runInContext(
        `(async function () {
            const ctx = { root: {}, destroyed: false, tabId: 't', generation: 1 };
            const direct = await prksRenderTabRoute(ctx, '#/works/W1', {});
            const approved = await prksCanLeaveTabContext(ctx, '#/folders');
            const refresh = await prksRenderTabRoute(ctx, '#/works/W1', { internalRefresh: true });
            const already = await prksRenderTabRoute(ctx, '#/works/W1', { leaveApproved: true });
            return { direct: direct, approved: approved, refresh: refresh, already: already, committed: committed };
        })()`,
        context
    );
    assertEq('missing script does not throw', missing.direct && missing.direct.cancelled, true);
    assertEq('missing script cancels the direct route', missing.direct && missing.direct.reason, 'cancelled');
    assertEq('missing script does not approve the direct route', missing.committed, 2);
    assertEq('missing script does not approve canLeave', missing.approved, false);
    assertEq('internal refresh still commits without a leave', missing.refresh && missing.refresh.committed, true);
    assertEq('leaveApproved still commits', missing.already && missing.already.committed, true);

    context.prksTabLeave = {
        calls: 0,
        run: function () {
            context.prksTabLeave.calls += 1;
            return Promise.resolve({ status: 'rejected-unsaved-edit' });
        },
        assessOwner: function () {
            return null;
        },
        flushOwner: function () {},
    };
    const present = await vm.runInContext(
        `(async function () {
            const before = committed;
            const ctx = { root: {}, destroyed: false, tabId: 't', generation: 1 };
            const direct = await prksRenderTabRoute(ctx, '#/folders', {});
            return { direct: direct, calls: prksTabLeave.calls, committed: committed - before };
        })()`,
        context
    );
    assertEq('present engine is asked', present.calls, 1);
    assertEq('present engine rejection stays cancelled', present.direct && present.direct.reason, 'unsaved-edit');
    assertEq('present engine rejection does not commit', present.committed, 0);

    // An engine that asks, and saves the notes only of an owner that may leave.
    Object.assign(context.prksTabLeave, {
        blocked: null,
        seen: [],
        run: async function (attempt) {
            const blocker = await attempt.assess();
            if (blocker) return blocker;
            attempt.flushNotes();
            attempt.commit();
            return { status: 'approved' };
        },
        assessOwner: function (ctx, destination) {
            context.prksTabLeave.seen.push(ctx.tabId + ' to ' + destination);
            return context.prksTabLeave.blocked;
        },
        flushOwner: function (ctx) { context.prksTabLeave.seen.push(ctx.tabId + ' saved'); },
    });
    async function leave(blocked) {
        Object.assign(context.prksTabLeave, { blocked: blocked, seen: [] });
        context.committed = 0;
        context.owner = { root: {}, destroyed: false, tabId: 't', generation: 1 };
        const route = await vm.runInContext("prksRenderTabRoute(owner, '#/folders', {})", context);
        const may = await vm.runInContext("prksCanLeaveTabContext(owner, '#/people')", context);
        return JSON.stringify([route && route.reason, context.committed, may, context.prksTabLeave.seen]);
    }
    assertEq('a dirty owner keeps its route', await leave({ status: 'rejected-unsaved-edit' }),
        JSON.stringify(['unsaved-edit', 0, false, ['t to #/folders', 't to #/people']]));
    assertEq('a clean owner saves its notes and goes', await leave(null),
        JSON.stringify([undefined, 1, true, ['t to #/folders', 't saved', 't to #/people', 't saved']]));

    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
}

run().catch(function (error) {
    console.log('FAIL  missing tab-leave selftest threw ' + (error && error.stack ? error.stack : error));
    process.exit(1);
});
