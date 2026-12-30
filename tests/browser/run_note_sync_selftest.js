'use strict';
/* Notes (#2346): the queue's rules for a Note, what the page shows of unsent
 * changes, and what an acknowledgement leaves in the offline cache. */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const root = globalThis;
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
root.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/note-state.js');
const readOrder = require('./lib/read_order.js');

const NOTE = 'N-' + 'A'.repeat(32);
let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
const settle = async () => { for (let i = 0; i < 24; i += 1) await new Promise(resolve => setTimeout(resolve, 1)); };
const queued = async store => (await store.listOperations()).filter(op => op.status !== 'acknowledged');
const at = (value, revision) => ({ value, revision });

async function setup() {
    const local = newStore();
    await local.getOrCreateDeviceId();
    readOrder.useQueue(local);
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null, setTimeout: () => 0, clearTimeout: () => {},
        prksRequest: async () => { throw new Error('no network in this test'); } });
    root.prksOfflineReconcileCreatedNote = offline.reconcileCreatedNote;
    root.prksOfflineReconcileNoteField = offline.reconcileNoteField;
    root.prksOfflineReconcileDeletedNote = offline.reconcileDeletedNote;
    return { local, cache };
}

/** Sends the queue to a server that answers with `answer(op)`; returns what it received. */
async function send(store, answer) {
    const sent = [];
    const runtime = root.createPrksSyncRuntime({ store, online: () => true,
        request: async (_path, options) => {
            const op = JSON.parse(options.body);
            sent.push(op);
            const data = Object.assign({ note_id: op.entity_id, code: 'ACKNOWLEDGED', changed: true }, answer(op));
            const refused = data.code !== 'ACKNOWLEDGED';
            return { ok: !refused, status: refused ? 409 : 200, json: async () => data };
        },
        handlers: { CREATE_NOTE: root.prksNoteCreateSyncHandler, SET_NOTE_FIELD: root.prksNoteFieldSyncHandler,
            DELETE_NOTE: root.prksNoteDeleteSyncHandler } });
    await runtime.wake();
    await settle();
    runtime.stop();
    return sent;
}
const held = async (cache, id) => { const row = await cache.getEntity('note', id); return row ? row.value : null; };
const listed = async cache => { const list = await cache.getList('notes:index'); return list ? list.value : null; };

async function aNoteMadeOfflineIsListedAndSentWithItsEdits() {
    const { local, cache } = await setup();
    await cache.putList('notes:index', []);
    const made = await local.createNote({ title: '  Two   ideas ', text: 'First' });
    assert.match(made.entity_id, /^N-[0-9A-F]{32}$/);
    assert.equal(made.payload.title, 'Two ideas', 'the title is stored as the server stores it');
    const saved = await local.saveNoteField(made.entity_id, 'text', 'Second', at('First', 0));
    assert.deepEqual(saved.depends_on, [made.op_id]);
    const ops = await local.listOperations();
    const [row] = root.prksEffectiveNotes([], ops);
    assert.deepEqual([row.id, row.title, row.excerpt], [made.entity_id, 'Two ideas', 'Second']);
    assert.equal(root.prksAcknowledgedNote(null, ops, made.entity_id).text, 'First');

    const sent = await send(local, op => (op.operation === 'SET_NOTE_FIELD'
        ? { field: 'text', server_revision: 1, value_omitted: true } : {}));
    assert.deepEqual(sent.map(op => op.operation), ['CREATE_NOTE', 'SET_NOTE_FIELD']);
    assert.equal((await queued(local)).length, 0);
    const note = await held(cache, made.entity_id);
    assert.deepEqual([note.title, note.text, note.title_revision, note.text_revision], ['Two ideas', 'Second', 0, 1]);
    assert.deepEqual((await listed(cache)).map(item => item.excerpt), ['Second']);
}

async function aLateAnswerToACreationListsTheNewerNote() {
    const { local, cache } = await setup();
    await cache.putList('notes:index', []);
    const { entity_id: id } = await local.createNote({ title: 'Mine', text: '' });
    await cache.putEntity('note', id, { id, title: 'Newer', text: 'Elsewhere', created_at: '2026-01-01 00:00:00',
        updated_at: '2026-01-02 00:00:00', title_revision: 3, text_revision: 2 });
    await send(local, () => ({}));
    assert.deepEqual((await listed(cache)).map(row => [row.title, row.excerpt]), [['Newer', 'Elsewhere']]);
}

async function oneSaveReplacesAnotherAndBackIsNothing() {
    const store = newStore();
    await store.saveNoteField(NOTE, 'title', 'One', at('Was', 4));
    await store.saveNoteField(NOTE, 'text', 'Body', at('', 2));
    const second = await store.saveNoteField(NOTE, 'title', 'Two', at('Was', 4));
    assert.equal(second.base_revision, 4);
    assert.deepEqual((await queued(store)).map(op => op.payload.value).sort(), ['Body', 'Two'],
        'the title and the text are separate changes');
    assert.equal(await store.saveNoteField(NOTE, 'title', ' Was ', at('Was', 4)), null);
    // Without the text of the base, no title counts as taken back.
    const unknown = await store.saveNoteField(NOTE, 'title', 'Two', at(null, 4));
    assert.deepEqual([unknown.payload.value, unknown.base_revision], ['Two', 4]);
    assert.equal(await store.saveNoteField(NOTE, 'title', 'Was', at('Was', 4)), null);
    assert.deepEqual((await queued(store)).map(op => op.payload.field), ['text']);
    const long = await store.saveNoteField(NOTE, 'text', 'x'.repeat(300000), at('', 2));
    assert.equal(long.payload.value.length, 300000, 'a text has the room of a File note');
    await assert.rejects(() => store.saveNoteField(NOTE, 'title', 'x'.repeat(241), at('', 0)));
    await assert.rejects(() => store.saveNoteField(NOTE, 'text', 'a\fb', at('', 2)), 'the server refuses control characters');
    await assert.rejects(() => store.createNote({ title: '', text: 'a\fb' }));
    await assert.rejects(() => store.saveNoteField(NOTE, 'other', 'x', at('', 0)),
        error => error.prksLocalStoreCode === 'invalid_envelope');
}

async function aNoteThatWasNeverSentIsDeletedWithoutAWord() {
    const store = newStore();
    const made = await store.createNote({ title: 'Idea', text: '' });
    await store.saveNoteField(made.entity_id, 'title', 'Better', at('Idea', 0));
    assert.equal(await store.deleteNote(made.entity_id, 'Better'), null);
    assert.equal((await queued(store)).length, 0);

    await store.saveNoteField(NOTE, 'text', 'unsent', at('', 0));
    const gone = await store.deleteNote(NOTE, 'Idea');
    assert.deepEqual((await queued(store)).map(op => op.operation), ['DELETE_NOTE'], 'an unsent edit goes with its note');
    assert.equal((await store.deleteNote(NOTE, 'Idea')).op_id, gone.op_id);
    await assert.rejects(() => store.saveNoteField(NOTE, 'text', 'more', at('', 0)),
        error => error.prksLocalStoreCode === 'entity_deleted');
    const rows = [{ id: NOTE, title: 'Idea', excerpt: '', updated_at: '2026-01-01 00:00:00' }];
    assert.deepEqual(root.prksEffectiveNotes(rows, await store.listOperations()), []);
}

async function anAcknowledgementMovesTheCachedNote() {
    const { local, cache } = await setup();
    const note = { id: NOTE, title: 'Was', text: 'Old', created_at: '2026-01-01 00:00:00',
        updated_at: '2026-01-01 00:00:00', title_revision: 3, text_revision: 5 };
    const other = { id: 'N-' + 'B'.repeat(32), title: 'Other', excerpt: '', created_at: '2026-01-02 00:00:00',
        updated_at: '2026-01-02 00:00:00' };
    await cache.putEntity('note', NOTE, note);
    await cache.putList('notes:index', [other, root.prksNoteSummary(note)]);
    await local.saveNoteField(NOTE, 'title', 'Now', at('Was', 3));
    await send(local, () => ({ field: 'title', server_revision: 4, value_omitted: true }));
    const after = await held(cache, NOTE);
    assert.deepEqual([after.title, after.title_revision, after.text, after.text_revision], ['Now', 4, 'Old', 5]);
    assert.deepEqual((await listed(cache)).map(row => row.title), ['Now', 'Other'], 'the changed note comes first');

    /* Another device wrote again before this answer arrived. */
    await cache.putEntity('note', NOTE, Object.assign({}, after, { title: 'Newer', title_revision: 9 }));
    await local.saveNoteField(NOTE, 'title', 'Mine', at('Now', 4));
    await send(local, () => ({ field: 'title', server_revision: 5, value_omitted: true }));
    assert.equal((await held(cache, NOTE)).title, 'Newer');
    assert.deepEqual((await listed(cache)).map(row => row.title), ['Newer', 'Other'], 'the list follows the newer title');

    await local.deleteNote(NOTE, 'Now');
    await send(local, () => ({}));
    assert.equal(await held(cache, NOTE), null);
    assert.deepEqual((await listed(cache)).map(row => row.title), ['Other']);
}

async function aSaveRetiresTheCopiesThatNameTheNote() {
    const { local, cache } = await setup();
    const copies = [['concept', 'C-1'], ['argument', 'A-1'], ['research-graph-core', 'snapshot']];
    const kept = async () => (await Promise.all(copies.map(([kind, id]) => cache.getEntity(kind, id))))
        .map(row => !!row);
    for (const [kind, id] of copies) await cache.putEntity(kind, id, { id, nodes: [], edges: [] });
    await local.saveNoteField(NOTE, 'title', 'Now', at('Was', 3));
    await send(local, () => ({ field: 'title', server_revision: 4, value_omitted: true }));
    assert.deepEqual(await kept(), [false, false, true], 'a title is in the backlinks, not in the graph');
    await local.saveNoteField(NOTE, 'text', '[[concept:New]]', at('', 0));
    await send(local, () => ({ field: 'text', server_revision: 1, value_omitted: true }));
    assert.deepEqual(await kept(), [false, false, false], 'the graph has no node for the new Concept');
}

async function aRefusedEditStaysAndShowsTheServersValue() {
    const { local, cache } = await setup();
    await cache.putEntity('note', NOTE, { id: NOTE, title: 'Was', text: '', created_at: '', updated_at: '',
        title_revision: 3, text_revision: 0 });
    await local.saveNoteField(NOTE, 'title', 'Mine', at('Was', 3));
    await send(local, () => ({ code: 'REVISION_CONFLICT', field: 'title', current_revision: 4, current_value: 'Theirs' }));
    const [op] = await queued(local);
    assert.equal(op.status, 'conflict');
    assert.equal(root.prksEffectiveNoteFields(await held(cache, NOTE), [op]).title, 'Was');

    /* The user reads the server's title and types again: the new title takes the place of the refused one. */
    await local.saveNoteField(NOTE, 'title', 'Again', at('Theirs', 4));
    const after = await queued(local);
    assert.deepEqual(after.map(row => [row.status, row.payload.value, row.base_revision]), [['pending', 'Again', 4]]);
}

async function aRefusedEditDoesNotHoldTheDeletion() {
    const { local } = await setup();
    await local.saveNoteField(NOTE, 'text', 'Mine', at('Was', 3));
    await send(local, () => ({ code: 'REVISION_CONFLICT', field: 'text', current_revision: 4, current_value: 'Theirs' }));
    await local.deleteNote(NOTE, 'Idea');
    const names = sent => sent.map(op => op.operation);
    assert.deepEqual(names(await send(local, () => ({ code: 'INVALID_ENVELOPE' }))), ['DELETE_NOTE']);
    const refused = (await queued(local)).find(op => op.operation === 'DELETE_NOTE');
    assert.equal(refused.status, 'conflict');
    const again = await local.deleteNote(NOTE, 'Idea');
    assert.deepEqual((await queued(local)).filter(op => op.operation === 'DELETE_NOTE').map(op => op.op_id), [again.op_id],
        'a refused deletion is asked again');
    assert.notEqual(again.op_id, refused.op_id);
}

async function aDeletionWaitsForTheAnswerToAnEditThatWasSent() {
    const { local } = await setup();
    await local.saveNoteField(NOTE, 'text', 'Mine', at('Was', 3));
    const ready = async () => {
        const rows = await local.listOperations();
        return root.prksNoteDeleteSyncHandler.readyToSend(rows.find(op => op.operation === 'DELETE_NOTE'),
            new Map(rows.map(op => [op.op_id, op])));
    };
    let during = null;
    const sent = await send(local, op => {
        if (op.operation === 'SET_NOTE_FIELD') during = local.deleteNote(NOTE, 'Idea').then(ready);
        return { field: 'text', server_revision: 4, value_omitted: true };
    });
    assert.equal(await during, false);
    assert.deepEqual(sent.map(op => op.operation), ['SET_NOTE_FIELD', 'DELETE_NOTE']);
}

(async () => {
    await aRefusedEditDoesNotHoldTheDeletion();
    await aDeletionWaitsForTheAnswerToAnEditThatWasSent();
    await aNoteMadeOfflineIsListedAndSentWithItsEdits();
    await aLateAnswerToACreationListsTheNewerNote();
    await oneSaveReplacesAnotherAndBackIsNothing();
    await aNoteThatWasNeverSentIsDeletedWithoutAWord();
    await anAcknowledgementMovesTheCachedNote();
    await aSaveRetiresTheCopiesThatNameTheNote();
    await aRefusedEditStaysAndShowsTheServersValue();
    console.log('note sync: ' + checks + ' checks passed');
})().catch(error => { console.error(error); process.exit(1); });
