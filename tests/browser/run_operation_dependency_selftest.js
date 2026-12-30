"use strict";
/* Operation DEPENDENCIES in the coordinator.
 *
 * An operation may name prerequisites -- a link to a Person this device created
 * and has not yet synchronized depends on that creation. The coordinator owns
 * three facts about them: order (never send before a prerequisite has
 * succeeded), outcome (a prerequisite the server REFUSED must not unlock
 * anything), and retention (a prerequisite stays until its dependents are gone).
 */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-role-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 12; i++) await tick(); }

function personAck(op) {
    return { code: 'ACKNOWLEDGED', person_id: op.entity_id, changed: true,
        person: { id: op.entity_id, first_name: 'Jane', last_name: 'Doe' } };
}
function roleAck(op) {
    return { code: 'ACKNOWLEDGED', work_id: op.entity_id,
        person_id: op.payload.person_id, role_type: op.payload.role_type,
        changed: true, server_revision: 1, present: true, credit_name: '',
        first_name: 'Jane', last_name: 'Doe' };
}

function runtimeFor(store, respond, reconciled) {
    const handlers = {
        CREATE_PERSON: Object.assign({}, globalThis.prksPersonSyncHandler,
            { reconcile: async () => { reconciled.push('person'); return true; } }),
        ADD_WORK_PERSON_ROLE: Object.assign({}, globalThis.prksWorkRoleSyncHandler,
            { reconcile: async () => { reconciled.push('role'); return true; } }),
        SET_WORK_PERSON_ROLE_CREDIT: Object.assign({}, globalThis.prksWorkRoleSyncHandler,
            { reconcile: async () => { reconciled.push('credit'); return true; } }),
    };
    return globalThis.createPrksSyncRuntime({ store, online: () => true, handlers,
        request: respond });
}

/* ---- order: the prerequisite goes first ---- */
async function ordering() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const role = await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(role.depends_on, [created.op_id]);

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === 'CREATE_PERSON' ? personAck(body) : roleAck(body)) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ['CREATE_PERSON', 'ADD_WORK_PERSON_ROLE'],
        'the Person is created on the server before anything links to it');
    assert.equal((await store.listOperations()).length, 0, 'and both retire');
}

/* ---- retention: a prerequisite outlives its own acknowledgement ---- */
async function retention() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);

    let allowRole = false;
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        if (body.operation === 'ADD_WORK_PERSON_ROLE' && !allowRole) {
            return { ok: false, status: 503, json: async () => ({}) };
        }
        return { ok: true, status: 200, json: async () =>
            (body.operation === 'CREATE_PERSON' ? personAck(body) : roleAck(body)) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();
    /* The creation succeeded but its dependent has not. Deleting it would
     * leave the role pointing at a prerequisite nothing can verify. */
    const rows = await store.listOperations();
    const prerequisite = rows.find(r => r.op_id === created.op_id);
    assert.ok(prerequisite, 'an acknowledged prerequisite is kept while a dependent needs it');
    assert.equal(prerequisite.status, 'acknowledged');
}

/* ---- outcome: a REFUSED prerequisite must not unlock its dependent ---- */
async function failedPrerequisite() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        if (body.operation === 'CREATE_PERSON') {
            /* A terminal refusal -- one the server can actually produce for
             * this family. This Person will never exist remotely. */
            return { ok: false, status: 400, json: async () =>
                ({ code: 'INVALID_ENVELOPE' }) };
        }
        return { ok: true, status: 200, json: async () => roleAck(body) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();

    /* The link must NOT be sent. A consumed operation is marked `acknowledged`
     * on its way out -- that is what "the server has spoken" means in this
     * store -- and reading that as success made a refused creation unlock the
     * very relationship it could never support. The server then refused that
     * too, which is a loop rather than a recovery. */
    assert.deepEqual(sent, ['CREATE_PERSON'], 'the dependent link is never attempted');
    const rows = await store.listOperations();
    const role = rows.find(r => r.operation === 'ADD_WORK_PERSON_ROLE');
    assert.ok(role, 'the user’s intent is kept, not silently dropped');
    assert.equal(role.status, 'conflict',
        'and surfaced as a decision rather than left stuck in "waiting to sync"');
    assert.equal(role.server_result.code, 'DEPENDENCY_FAILED');
}

/* ---- readiness is judged on OUTCOME, not on local status alone ---- */
async function readinessJudgesOutcome() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    /* A prerequisite the server REFUSED. It is marked acknowledged because
     * nothing further is owed; a failed result must never unlock its
     * dependent, including after a restart between refusal and propagation. */
    await store.updateOperationSyncState(created.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        sent.push(JSON.parse(options.body).operation);
        return { ok: true, status: 200, json: async () => roleAck(JSON.parse(options.body)) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, [], 'a refused prerequisite never makes its dependent eligible');
    const refusedRole = (await store.listOperations()).find(
        row => row.operation === 'ADD_WORK_PERSON_ROLE');
    assert.equal(refusedRole.status, 'conflict',
        'recovery converts an unreachable dependent into a Diagnostics decision');
    assert.equal(refusedRole.server_result.code, 'DEPENDENCY_FAILED');

    /* A different prerequisite that actually SUCCEEDED unlocks its
     * dependent. Do not mutate the refused prerequisite into a fictitious
     * success: the dependent is now durably failed and cannot be resurrected
     * by rewriting the server outcome in test data. */
    const goodStore = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const goodPerson = await goodStore.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await goodStore.saveWorkPersonRole('W-2',
        { person_id: goodPerson.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    await goodStore.updateOperationSyncState(goodPerson.op_id, {
        status: 'acknowledged', server_result: null });
    const second = runtimeFor(goodStore, async (_path, options) => {
        sent.push(JSON.parse(options.body).operation);
        return { ok: true, status: 200, json: async () => roleAck(JSON.parse(options.body)) };
    }, []);
    await second.wake();
    await settle();
    second.stop();
    assert.deepEqual(sent, ['ADD_WORK_PERSON_ROLE'],
        'only an actual successful prerequisite unlocks the role');
}

/* ---- the dependent walk fails: the dependent waits, and the next wake repairs it ---- */
async function failedPropagationKeepsDependentUnsent() {
    const factory = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: factory, uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const operations = factory.__databases.get('prks-local-v2:test')._stores.get('operations');
    let walkFails = true;
    // Only the walk aborts at commit; the refusal itself is stored.
    const failingWalk = Object.assign({}, store, { markDependentsFailed: async opId => {
        operations.failCommit = walkFails;
        try { return await store.markDependentsFailed(opId); } finally { operations.failCommit = false; }
    } });

    const sent = [];
    const respond = async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        if (body.operation === 'CREATE_PERSON') {
            return { ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) };
        }
        return { ok: true, status: 200, json: async () => roleAck(body) };
    };
    const first = runtimeFor(failingWalk, respond, []);
    await first.wake();
    await settle();
    first.stop();
    assert.deepEqual(sent, ['CREATE_PERSON'], 'a refused prerequisite never unlocks its dependent');
    let rows = await store.listOperations();
    assert.equal(rows.find(r => r.op_id === created.op_id).server_result.code, 'INVALID_ENVELOPE');
    assert.equal(rows.find(r => r.operation === 'ADD_WORK_PERSON_ROLE').status, 'pending',
        'the failed walk left the dependent unsettled');

    /* The refusal was seen and its row consumed, and the walk fails again. */
    await store.updateOperationSyncState(created.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });
    const consumed = runtimeFor(failingWalk, respond, []);
    await consumed.wake();
    await settle();
    consumed.stop();
    assert.deepEqual(sent, ['CREATE_PERSON'], 'a consumed refusal is not a success');

    walkFails = false;
    const next = runtimeFor(failingWalk, respond, []);
    await next.wake();
    await settle();
    next.stop();
    assert.deepEqual(sent, ['CREATE_PERSON'], 'the next wake does not send it either');
    rows = await store.listOperations();
    const role = rows.find(r => r.operation === 'ADD_WORK_PERSON_ROLE');
    assert.equal(role.status, 'conflict', 'the next wake repairs the dependent');
    assert.equal(role.server_result.code, 'DEPENDENCY_FAILED');
}

/* ---- a server that disagrees about dependencies is terminal, not retried ---- */
async function unsatisfiedDependencyIsTerminal() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);

    let attempts = 0;
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        if (body.operation === 'CREATE_PERSON') {
            return { ok: true, status: 200, json: async () => personAck(body) };
        }
        attempts += 1;
        return { ok: false, status: 400, json: async () => ({ code: 'UNSATISFIED_DEPENDENCY' }) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();
    /* The coordinator only sends what it believes is ready, so a server that
     * says otherwise is describing a state this device cannot argue with.
     * Retrying it forever burns the queue behind it.
     *
     * Asserted on the OUTCOME rather than the attempt count: a merely
     * unrecognized response also stops after one attempt in a short window --
     * it is just waiting out a backoff -- so counting attempts cannot tell a
     * terminal refusal from a scheduled retry. A terminal one settles. */
    assert.equal(attempts, 1);
    const rows = await store.listOperations();
    const role = rows.find(r => r.operation === 'ADD_WORK_PERSON_ROLE');
    assert.ok(role, 'the intent is kept for the user to resolve');
    assert.equal(role.status, 'conflict', 'settled, not left pending for another try');
    assert.equal(role.last_error, null, 'and not recorded as a transport failure');
}

/* ---- A chain of three: failure travels the WHOLE graph ---- */
async function failurePropagatesThroughAChain() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    /* A realistic chain, not a contrived one. The Person does not exist on the
     * server yet, so the link waits for its creation; the credit names a role
     * that does not exist there either, so it waits for the link. */
    const create = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const link = await store.saveWorkPersonRole('W-1',
        { person_id: create.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const credit = await store.enqueueOperation({
        operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
        payload: { person_id: create.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
        base_revision: 0, depends_on: [link.op_id],
    });
    assert.deepEqual(link.depends_on, [create.op_id]);
    assert.deepEqual(credit.depends_on, [link.op_id]);

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        if (body.operation === 'CREATE_PERSON') {
            return { ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) };
        }
        return { ok: true, status: 200, json: async () => roleAck(body) };
    }, []);
    await runtime.wake();
    await settle();
    runtime.stop();

    assert.deepEqual(sent, ['CREATE_PERSON'], 'nothing downstream of the refusal is attempted');
    const rows = await store.listOperations();
    const byId = new Map(rows.map(r => [r.op_id, r]));

    const refused = byId.get(create.op_id);
    assert.ok(refused, 'the refused prerequisite is kept while anything still names it');
    assert.equal(refused.status, 'conflict', 'a refused Person is a decision for the user, never dropped');
    assert.equal(refused.server_result.code, 'INVALID_ENVELOPE', 'and it records WHAT it said');

    /* The direct dependent was always handled. The one BEHIND it was not:
     * marking a single edge left the tail of every chain pending forever,
     * waiting on an operation that had itself become a decision the user has
     * not made -- invisible in the queue and impossible to clear. */
    assert.equal(byId.get(link.op_id).status, 'conflict');
    assert.equal(byId.get(link.op_id).server_result.code, 'DEPENDENCY_FAILED');
    assert.equal(byId.get(credit.op_id).status, 'conflict',
        'the second hop is settled too, not left waiting behind the first');
    assert.equal(byId.get(credit.op_id).server_result.code, 'DEPENDENCY_FAILED');
    assert.equal(byId.get(credit.op_id).last_error, null,
        'and not dressed up as a transport failure it could retry out of');

    assert.equal(rows.filter(r => r.status === 'pending' || r.status === 'syncing').length, 0,
        'no operation is left waiting on a chain that can never complete');
}

/* ---- a role change: the old link goes only when the new one is accepted ---- */
async function removalWaitsForTheNewRole() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const save = (role, state, base, after) => store.saveWorkPersonRole('W-1',
        { person_id: 'P-1', role_type: role, state }, { state: base, revision: 3 }, null, null, after);
    const find = async (op) => (await store.listOperations()).find(row => row.op_id === op.op_id);
    const added = await save('Editor', '', null);
    const removed = await save('Author', null, '', added.op_id);
    assert.deepEqual(removed.depends_on, [added.op_id]);
    // Another name on the new link, before it was sent: the removal follows the new intent.
    const renamed = await save('Editor', 'J. Doe', null);
    assert.deepEqual((await find(removed)).depends_on, [renamed.op_id]);
    // Changed again before it was sent: the first removal waits for the last addition.
    const again = await save('Translator', '', null);
    await save('Editor', null, null, again.op_id);
    assert.deepEqual((await find(removed)).depends_on, [again.op_id]);
    // The new link is taken back: nothing is left to wait for.
    await save('Translator', null, null);
    assert.deepEqual((await find(removed)).depends_on, []);
    // Another role is not the one it waited for. Undo brings that one back.
    await save('Reviewer', '', null);
    assert.deepEqual((await find(removed)).depends_on, []);
    const back = await save('Translator', '', null);
    assert.deepEqual((await find(removed)).depends_on, [back.op_id]);
}

/* ---- branching: every descendant blocked, each exactly once ---- */
async function failureFansOutWithoutRepeating() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    //  A -> B -> D
    //   \-> C
    const a = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const b = await store.saveWorkPersonRole('W-1',
        { person_id: a.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const c = await store.saveWorkPersonRole('W-2',
        { person_id: a.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const d = await store.enqueueOperation({
        operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
        payload: { person_id: a.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
        base_revision: 0, depends_on: [b.op_id],
    });
    assert.deepEqual(b.depends_on, [a.op_id]);
    assert.deepEqual(c.depends_on, [a.op_id]);

    /* Driven through the store directly: the RETURN of the walk is what proves
     * "exactly once", and a status check afterwards cannot -- writing the same
     * conflict twice leaves an indistinguishable row. */
    await store.updateOperationSyncState(a.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });
    const marked = await store.markDependentsFailed(a.op_id);
    assert.equal(marked.length, 3, 'both branches and the far side of one of them');
    assert.equal(new Set(marked).size, 3, 'and no operation is marked twice');
    assert.deepEqual([...marked].sort(), [b.op_id, c.op_id, d.op_id].sort());

    const byId = new Map((await store.listOperations()).map(r => [r.op_id, r]));
    [b, c, d].forEach(op => {
        assert.equal(byId.get(op.op_id).status, 'conflict');
        assert.equal(byId.get(op.op_id).server_result.code, 'DEPENDENCY_FAILED');
    });

    // Idempotent: a second pass has nothing left to say about the same rows.
    assert.deepEqual(await store.markDependentsFailed(a.op_id), [],
        'a repeated walk does not restate conflicts it already recorded');

    /* A DIAMOND is what actually exercises the visited set: the tree above
     * reaches every row by exactly one path, so it would pass without one.
     * Here the last operation is reachable through both branches. */
    const store2 = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const root = await store2.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const left = await store2.saveWorkPersonRole('W-1',
        { person_id: root.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const right = await store2.saveWorkPersonRole('W-2',
        { person_id: root.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const joined = await store2.enqueueOperation({
        operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
        payload: { person_id: root.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
        base_revision: 0, depends_on: [left.op_id, right.op_id],
    });
    await store2.updateOperationSyncState(root.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });
    const fromDiamond = await store2.markDependentsFailed(root.op_id);
    assert.equal(fromDiamond.length, 3, 'three rows, however many paths lead to them');
    assert.equal(fromDiamond.filter(id => id === joined.op_id).length, 1,
        'the row both branches reach is marked once, not once per path');
}

/* ---- resolving a conflict must not orphan what waits behind it ---- */
async function resolutionDoesNotOrphanDependents() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const a = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const b = await store.saveWorkPersonRole('W-1',
        { person_id: a.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const c = await store.enqueueOperation({
        operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
        payload: { person_id: a.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
        base_revision: 0, depends_on: [b.op_id],
    });

    /* DISCARD. The row leaves the store entirely, so anything naming it would
     * be left pointing at an operation that no longer exists -- never eligible,
     * never shown, never retired. */
    await store.updateOperationSyncState(b.op_id, {
        status: 'conflict', server_result: { code: 'ENTITY_NOT_FOUND' } });
    await store.resolveConflict(b.op_id, false);
    let rows = await store.listOperations();
    assert.equal(rows.some(r => r.op_id === b.op_id), false, 'the discarded row is gone');
    const stranded = rows.find(r => r.op_id === c.op_id);
    assert.equal(stranded.status, 'conflict', 'and what waited on it became a decision of its own');
    assert.equal(stranded.server_result.code, 'DEPENDENCY_FAILED');

    /* REAPPLY. The intent survives under a NEW op_id, so its waiters follow it
     * there rather than keeping the id of an envelope the store discarded. */
    const store2 = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const p = await store2.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const role = await store2.saveWorkPersonRole('W-1',
        { person_id: p.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    const dependent = await store2.enqueueOperation({
        operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
        payload: { person_id: p.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
        base_revision: 0, depends_on: [role.op_id],
    });
    await store2.updateOperationSyncState(role.op_id, {
        status: 'conflict',
        server_result: { code: 'REVISION_CONFLICT', current_revision: 7 } });
    const replacement = await store2.resolveConflict(role.op_id, true);
    assert.ok(replacement && replacement.op_id !== role.op_id);
    const moved = (await store2.listOperations()).find(r => r.op_id === dependent.op_id);
    assert.deepEqual(moved.depends_on, [replacement.op_id],
        'the waiter is repointed at the envelope that carries the intent now');
    assert.equal(moved.status, 'pending', 'and is still the user’s live intent, not a conflict');
}

/* ---- a failed prerequisite cannot acquire NEW dependents ---- */
async function failedPrerequisiteRefusesNewDependents() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const a = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    /* A dependent is what KEEPS the refused row in the store: retirement waits
     * for dependents, so a failed prerequisite is exactly the kind of row that
     * is still there to be named by mistake. */
    const b = await store.saveWorkPersonRole('W-1',
        { person_id: a.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(b.depends_on, [a.op_id]);
    await store.updateOperationSyncState(a.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });

    const before = (await store.listOperations()).length;
    await assert.rejects(
        () => store.enqueueOperation({
            operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-1',
            payload: { person_id: a.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
            base_revision: 0, depends_on: [a.op_id],
        }),
        e => {
            /* A code of its own, not `invalid_envelope`: the envelope is
             * perfectly well formed, and the caller can only explain this to
             * the user if it can tell the two apart. */
            assert.equal(e.prksLocalStoreCode, 'dependency_failed');
            assert.ok(e.message.indexOf(a.op_id) !== -1, 'it names WHICH prerequisite');
            assert.ok(e.message.indexOf('INVALID_ENVELOPE') !== -1, 'and what happened to it');
            return true;
        });
    /* Nothing written. Persisting it as `pending` would be a row that can never
     * become eligible: invisible in the queue's own terms, and not a decision
     * the user was ever offered. */
    assert.equal((await store.listOperations()).length, before,
        'the doomed operation is refused, not stored and settled afterwards');

    /* Mixed prerequisites: one succeeded, one failed. The whole enqueue goes. */
    const healthy = await store.createPerson({ first_name: 'Ada', last_name: 'Lovelace' });
    await store.updateOperationSyncState(healthy.op_id, {
        status: 'acknowledged', server_result: null });
    await assert.rejects(
        () => store.enqueueOperation({
            operation: 'SET_WORK_PERSON_ROLE_CREDIT', entity_type: 'work', entity_id: 'W-2',
            payload: { person_id: a.entity_id, role_type: 'Author', credit_name: 'J. Doe' },
            base_revision: 0, depends_on: [healthy.op_id, a.op_id],
        }),
        e => e.prksLocalStoreCode === 'dependency_failed');

    /* Control: a prerequisite still IN FLIGHT is a perfectly ordinary
     * dependency. The rule is about a terminal outcome, not about being
     * unacknowledged -- a guard that refused this would forbid the entire
     * feature. */
    const live = await store.createPerson({ first_name: 'Grace', last_name: 'Hopper' });
    const ok = await store.enqueueOperation({
        operation: 'ADD_WORK_PERSON_ROLE', entity_type: 'work', entity_id: 'W-3',
        payload: { person_id: live.entity_id, role_type: 'Author', credit_name: '' },
        base_revision: 0, depends_on: [live.op_id],
    });
    assert.deepEqual(ok.depends_on, [live.op_id]);
    assert.equal(ok.status, 'pending');

    /* And an already-SUCCEEDED prerequisite may still be named: it is satisfied
     * the moment it is read, so nothing is stranded. */
    const alsoOk = await store.enqueueOperation({
        operation: 'ADD_WORK_PERSON_ROLE', entity_type: 'work', entity_id: 'W-4',
        payload: { person_id: healthy.entity_id, role_type: 'Author', credit_name: '' },
        base_revision: 0, depends_on: [healthy.op_id],
    });
    assert.deepEqual(alsoOk.depends_on, [healthy.op_id]);
}

/* ---- the family writer does not hand the boundary a dead prerequisite ---- */
async function roleSaveRejectsAFailedCreation() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const create = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    await store.saveWorkPersonRole('W-1',
        { person_id: create.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    await store.updateOperationSyncState(create.op_id, {
        status: 'acknowledged', server_result: { code: 'INVALID_ENVELOPE' } });

    const before = (await store.listOperations()).length;
    /* The creation row is still present -- retained for the dependent that
     * already names it -- so a lookup that asks only "is there a CREATE_PERSON
     * for this id" finds it and attaches a dependency that can never clear.
     * Nor is silently dropping the dependency an answer: the link would then be
     * sent for a Person the server has never heard of. */
    await assert.rejects(
        () => store.saveWorkPersonRole('W-2',
            { person_id: create.entity_id, role_type: 'Editor', state: '' },
            { state: null, revision: 0 }, null),
        e => {
            assert.equal(e.prksLocalStoreCode, 'dependency_failed');
            /* The FAMILY's diagnosis, not the boundary's. Letting the lookup
             * hand a dead prerequisite to the enqueue guard would also reject
             * -- with a message naming an op_id and a protocol code, which
             * tells the user nothing about the Person they were trying to
             * link. The writer knows what the dependency MEANS here. */
            assert.ok(/person/i.test(e.message) && !/depends_on/.test(e.message),
                'the refusal explains the Person, not the envelope');
            return true;
        });
    assert.equal((await store.listOperations()).length, before,
        'and no role operation is written for a Person that cannot exist');

    /* Control: the same save against a creation still in flight is ordinary. */
    const live = await store.createPerson({ first_name: 'Ada', last_name: 'Lovelace' });
    const role = await store.saveWorkPersonRole('W-2',
        { person_id: live.entity_id, role_type: 'Editor', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(role.depends_on, [live.op_id]);

    /* Control: once creation has SUCCEEDED the Person is canonical, so a later
     * role names no prerequisite at all. */
    await store.updateOperationSyncState(live.op_id, {
        status: 'acknowledged', server_result: null });
    const later = await store.saveWorkPersonRole('W-3',
        { person_id: live.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(later.depends_on, [],
        'an acknowledged creation needs no dependency and must not keep the row alive');
}

/* A read on reconnect waits for the queue: one taken between sending an
 * edit and its acknowledgement cannot prove that ACK. */
async function settledWaitsForTheQueue() {
    const rows = [{ op_id: 'a', operation: 'CREATE_PERSON', status: 'pending' },
        { op_id: 'b', operation: 'UNKNOWN_FAMILY', status: 'pending' }];
    const store = { listOperations: async () => rows.slice() };
    const runtime = globalThis.createPrksSyncRuntime({ store, online: () => false,
        handlers: { CREATE_PERSON: globalThis.prksPersonSyncHandler } });
    let done = false;
    const waiting = runtime.settled(5000).then(() => { done = true; });
    await settle();
    assert.equal(done, false, 'an operation still to send keeps the queue unsettled');
    rows[0].status = 'syncing';
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(done, false, 'and so does one in flight');
    rows.splice(0, 1);
    await waiting;
    assert.equal(done, true, 'an operation no handler sends does not hold it');
    rows.unshift({ op_id: 'c', operation: 'CREATE_PERSON', status: 'pending' });
    const started = Date.now();
    await runtime.settled(200);
    assert(Date.now() - started >= 200, 'a queue that cannot send waits out the timeout');
}

async function main() {
    await settledWaitsForTheQueue();
    await ordering();
    await retention();
    await failedPrerequisite();
    await readinessJudgesOutcome();
    await failedPropagationKeepsDependentUnsent();
    await unsatisfiedDependencyIsTerminal();
    await failurePropagatesThroughAChain();
    await removalWaitsForTheNewRole();
    await failureFansOutWithoutRepeating();
    await resolutionDoesNotOrphanDependents();
    await failedPrerequisiteRefusesNewDependents();
    await roleSaveRejectsAFailedCreation();
    console.log('All ' + checks + ' operation dependency checks passed');
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
