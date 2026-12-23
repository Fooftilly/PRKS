"use strict";
/* A final server refusal of one operation settles that operation and lets the
 * queue go on; a temporary one is retried. The argument is the JSON map of the
 * server's own answers: `content` (a body it cannot take) and `transport` (a
 * body it could not read). */
const assert = require('assert/strict');
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/i18n.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/work-notes-state.js');
require('../../frontend/js/argument-state.js');
require('../../frontend/js/pdf-work-runtime.js');

const SERVER = JSON.parse(process.argv[2]);
const RESEARCH = 'SET_WORK_RESEARCH_NOTE';
const PRIVATE = 'SET_WORK_PRIVATE_NOTE';
const REFUSED = { code: 'INVALID_ENVELOPE' };
const HALF = 'call back \ud83d';
const base = { value: '', revision: 0 };
const isWellFormed = text => !/\p{Surrogate}/u.test(text);

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const databases = new WeakMap();
function newStore() {
    const indexedDB = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB, uuid });
    databases.set(store, indexedDB);
    return store;
}
const byId = async (store, op) => (await store.listOperations()).find(row => row.op_id === op.op_id);

const silent = handler => Object.assign({}, handler, { reconcile: async () => true });
const HANDLERS = {
    [RESEARCH]: silent(globalThis.prksNoteSyncHandler),
    [PRIVATE]: silent(globalThis.prksNoteSyncHandler),
    CREATE_ARGUMENT: silent(globalThis.prksArgumentCreateSyncHandler),
    SET_ARGUMENT_SOURCES: silent(globalThis.prksArgumentSourcesSyncHandler),
};
const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
const noteAck = op => reply(200, { work_id: op.entity_id, code: 'ACKNOWLEDGED', changed: true, server_revision: 1,
    value_omitted: true, note_kind: op.operation === RESEARCH ? 'work-research-note' : 'work-private-note' });

/** One queue against `answer(op, nth)`; `wake(minutes)` moves the clock past any backoff. */
function queue(answer, store = newStore()) {
    const sent = [];
    let clock = Date.now();
    const runtime = globalThis.createPrksSyncRuntime({ store, handlers: HANDLERS, online: () => true, now: () => clock,
        request: async (_path, options) => {
            const op = JSON.parse(options.body);
            sent.push(op.op_id);
            return answer(op, sent.filter(id => id === op.op_id).length);
        } });
    return { store, sent, wake: async minutes => {
        clock += (minutes || 0) * 60000;
        await runtime.wake();
        runtime.stop();
    } };
}
const sends = (q, op) => q.sent.filter(id => id === op.op_id).length;

const done = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});

/** A sent row whose text no save of this build could queue, written straight to the database. */
async function queueRaw(store, operation, workId, text) {
    const row = await store.saveWorkNote(workId, operation, 'placeholder', base);
    await store.claimOperation(row.op_id);
    await store.updateOperationSyncState(row.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' });
    const db = await done(databases.get(store).open('prks-local-v2:test'));
    const raw = Object.assign(await byId(store, row), { payload: { text } });
    await done(db.transaction('operations', 'readwrite').objectStore('operations').put(raw));
    db.close();
    assert.equal((await byId(store, row)).payload.text, text);
    return raw;
}

/** What the server does with a sync body: refuse lone surrogates, else acknowledge the note. */
const server = op => isWellFormed(op.payload.text) ? noteAck(op) : reply(SERVER.content.status, SERVER.content.body);

const tests = {
    async argument_version_required_is_one_conflict() {
        const refuse = op => reply(409, { argument_id: op.entity_id, code: 'ARGUMENT_SOURCE_VERSION_REQUIRED' });
        for (const enqueue of [
            store => store.createArgument({ name: 'A', sources: [{ work_id: 'W-1', pages: '12' }] }),
            store => store.setArgumentSources('A-' + '1'.repeat(32), [{ work_id: 'W-1', pages: '12' }],
                { sources: [], revision: 0 }),
        ]) {
            const q = queue(op => op.operation === PRIVATE ? noteAck(op) : refuse(op));
            const op = await enqueue(q.store);
            const later = await q.store.saveWorkNote('W-2', PRIVATE, 'later', base);
            await q.wake();
            assert.deepEqual(q.sent, [op.op_id, later.op_id], op.operation + ': the later change is sent in the same drain');
            await q.wake(10);
            assert.equal(sends(q, op), 1, op.operation + ' is sent once');
            const row = await byId(q.store, op);
            assert.equal(row.status, 'conflict');
            assert.deepEqual(row.server_result, { code: 'ARGUMENT_SOURCE_VERSION_REQUIRED' });
            assert.equal(await byId(q.store, later), undefined, 'the later change is acknowledged and retired');
        }
    },

    async refused_note_keeps_its_text_and_the_queue_goes_on() {
        const q = queue(server);
        const stuck = await queueRaw(q.store, RESEARCH, 'W-1', HALF);
        const later = await q.store.saveWorkNote('W-2', RESEARCH, 'later', base);
        await q.wake(10);
        assert.deepEqual(q.sent, [stuck.op_id, later.op_id]);
        await q.wake(10);
        assert.equal(sends(q, stuck), 1, 'a refused note is not sent again');
        const row = await byId(q.store, stuck);
        assert.equal(row.status, 'conflict');
        assert.deepEqual(row.server_result, REFUSED);
        assert.equal(row.payload.text, HALF, 'the typed text is kept');
        assert.equal(await byId(q.store, later), undefined);
    },

    async refused_note_can_be_edited_or_discarded() {
        for (const operation of [RESEARCH, PRIVATE]) {
            const q = queue(server);
            const stuck = await queueRaw(q.store, operation, 'W-1', HALF);
            await q.wake(10);
            let told = 0;
            q.store.onConflictsChanged(() => { told += 1; });
            const edited = await q.store.saveWorkNote('W-1', operation, HALF + ' tomorrow', base);
            assert.equal(told, 1, 'other tabs learn the conflict is gone');
            assert.equal(edited.payload.text, 'call back \ufffd tomorrow');
            assert.equal(await byId(q.store, stuck), undefined, 'the edit replaces the refused note');
            await q.wake(10);
            assert.equal(await byId(q.store, edited), undefined, 'the edit is acknowledged');

            const other = await queueRaw(q.store, operation, 'W-3', HALF);
            await q.wake(10);
            await q.store.resolveConflict(other.op_id, false);
            assert.equal(await byId(q.store, other), undefined);
        }
    },

    async other_conflicts_still_need_their_resolution() {
        const store = newStore();
        for (const result of [{ code: 'REVISION_CONFLICT', current_revision: 3 }, { code: 'ENTITY_NOT_FOUND' }]) {
            const workId = 'W-' + result.code;
            const row = await store.saveWorkNote(workId, RESEARCH, 'mine', base);
            await store.claimOperation(row.op_id);
            await store.updateOperationSyncState(row.op_id, { status: 'conflict', server_result: result });
            await assert.rejects(store.saveWorkNote(workId, RESEARCH, 'newer', base),
                error => error.prksLocalStoreCode === 'scope_busy');
            assert.equal((await byId(store, row)).payload.text, 'mine');
        }
    },

    async temporary_failures_are_retried() {
        for (const [name, failure] of Object.entries(SERVER.transport).concat([
            ['5xx', { status: 503, body: { error: 'unavailable' } }],
            ['5xx with the content code', { status: 502, body: SERVER.content.body }],
            ['no reason given', { status: 400, body: { code: 'invalid_request' } }],
            ['other status', { status: 409, body: SERVER.content.body }],
        ])) {
            const q = queue((op, nth) => nth === 1 ? reply(failure.status, failure.body) : noteAck(op));
            const op = await q.store.saveWorkNote('W-1', RESEARCH, 'text', base);
            await q.wake();
            assert.equal((await byId(q.store, op)).status, 'pending', name + ' keeps the change queued');
            await q.wake(10);
            assert.equal(sends(q, op), 2, name + ' is sent again');
            assert.equal(await byId(q.store, op), undefined, name + ' is acknowledged on the retry');
        }
    },

    async lone_surrogates_never_reach_the_queue() {
        const store = newStore();
        for (const [operation, workId] of [[RESEARCH, 'W-1'], [PRIVATE, 'W-1']]) {
            const row = await store.saveWorkNote(workId, operation, '\udc00a \ud83d\udc4d \ud83d', base);
            assert.equal(row.payload.text, '\ufffda \ud83d\udc4d \ufffd', 'a whole emoji stays');
            const again = await store.saveWorkNote(workId, operation, '\udc00a \ud83d\udc4d \ud83d', base);
            assert.equal(again.op_id, row.op_id, 'the same text is the same change');
        }
        assert.equal(await store.saveWorkNote('W-2', RESEARCH, HALF, { value: 'call back \ufffd', revision: 4 }), null,
            'text the server already holds queues nothing');
        const carried = await store.saveWorkNote('W-3', PRIVATE, HALF, base);
        assert.ok(carried);
        assert.equal(await store.saveWorkNote('W-3', PRIVATE, '', base, { cancelPendingText: HALF }), null,
            'a carried reminder is cancelled by the text its editor holds');
        assert.equal(await byId(store, carried), undefined);
    },

    async annotation_hint_text_is_well_formed() {
        const hint = contents => {
            const runtime = globalThis.createWorkPdfRuntime({ workId: 'W-1' });
            runtime.annotationList.items = [{ id: 'a', page: 0, contents }];
            return runtime.getAnnotationHints()[0].displayText;
        };
        const x = 'x'.repeat(47);
        assert.equal(hint(x + '\ud83d\udc4d ok'), x + ' - p. 1', 'an emoji across the cut is left out whole');
        assert.equal(hint(x.slice(1) + '\ud83d\udc4d ok'), x.slice(1) + '\ud83d\udc4d - p. 1', 'an emoji before the cut stays');
        assert.equal(hint('a\ud83d b'), 'a\ufffd b - p. 1');
        assert.equal(hint('plain'), 'plain - p. 1');
    },
};

(async () => {
    let failed = 0;
    for (const [name, run] of Object.entries(tests)) {
        try {
            await run();
            console.log('ok ' + name);
        } catch (error) {
            failed += 1;
            console.log('FAILED ' + name + '\n' + (error && error.stack));
        }
    }
    console.log(Object.keys(tests).length + ' tests, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
})();
