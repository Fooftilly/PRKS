"use strict";
require('./lib/virtual_time.js').installVirtualTime();
const fs = require('fs');
const os = require('os');
const path = require('path');
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const readOrder = require('./lib/read_order.js');
const { loadFrontendFunctions } = require('./lib/top_level_function.js');
readOrder.install();
require('../../frontend/js/i18n.js');
require('../../frontend/js/work-notes-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 5; i++) await tick(); }
async function until(predicate, label) {
    for (let i = 0; i < 200; i++) {
        if (await predicate()) return;
        await tick();
    }
    assert.fail('timed out waiting for ' + label);
}

const RESEARCH = 'SET_WORK_RESEARCH_NOTE';
const PRIVATE = 'SET_WORK_PRIVATE_NOTE';
const RESEARCH_KIND = 'work-research-note';
const PRIVATE_KIND = 'work-private-note';

function observed(value, revision) {
    return { value, revision };
}

function noteRows(rows, operation, workId) {
    return (rows || []).filter(r => r.operation === operation && r.entity_id === workId);
}

/* ---- acknowledged base is the canonical Work, never the overlay ---- */
function acknowledgedBase() {
    const work = { id: 'W-1', text_content: 'A', private_notes: 'P', research_note_revision: 3, private_note_revision: 4 };
    const ops = [
        { operation: RESEARCH, entity_type: 'work', entity_id: 'W-1', status: 'pending',
            payload: { text: 'B' } },
        { operation: PRIVATE, entity_type: 'work', entity_id: 'W-1', status: 'pending',
            payload: { text: 'Q' } },
    ];
    const effective = globalThis.prksEffectiveNoteWork(work, ops);
    assert.equal(effective.text_content, 'B');
    assert.equal(effective.private_notes, 'Q');
    assert.equal(JSON.stringify(work), JSON.stringify({ id: 'W-1', text_content: 'A', private_notes: 'P',
        research_note_revision: 3, private_note_revision: 4 }), 'the acknowledged Work is never mutated');

    const base = globalThis.prksAcknowledgedWorkNoteBase(work);
    assert.deepEqual(base.research, { value: 'A', revision: 3 });
    assert.deepEqual(base.private, { value: 'P', revision: 4 });
    assert.notEqual(base.research.value, effective.text_content,
        'the base must not be derived from an already-effective Work');
    assert.equal(globalThis.prksAcknowledgedWorkNoteBase(effective).research.value, 'B',
        'feeding it an effective Work is a caller bug; the helper itself does not overlay');

    const empty = globalThis.prksAcknowledgedWorkNoteBase(
        { id: 'W-1', text_content: '', private_notes: null, research_note_revision: 0, private_note_revision: 0 });
    assert.deepEqual(empty.private, { value: '', revision: 0 });
    assert.equal(globalThis.prksAcknowledgedWorkNoteBase({ id: 'W-1', text_content: 'A', private_notes: 'P' }), null,
        'a Work without its note revisions gives no base');
}

/* ---- handler contract: compact results, never note bodies ---- */
function handlerContract() {
    const handler = globalThis.prksNoteSyncHandler;
    const researchOp = { operation: RESEARCH, entity_id: 'W-1', payload: { text: 'B' } };
    const privateOp = { operation: PRIVATE, entity_id: 'W-1', payload: { text: 'Q' } };

    const ack = { work_id: 'W-1', note_kind: RESEARCH_KIND, code: 'ACKNOWLEDGED',
        changed: true, server_revision: 2, value_omitted: true };
    assert.equal(handler.isResult(ack, researchOp), true);
    assert.equal(handler.isResult(ack, privateOp), false, 'kinds must not mix');
    assert.equal(handler.isResult(Object.assign({}, ack, { text: 'B' }), researchOp), false,
        'an acknowledgement must not carry the body');
    assert.equal(handler.isResult(Object.assign({}, ack, { value_omitted: false }), researchOp), false);
    assert.equal(handler.isResult(Object.assign({}, ack, { work_id: 'W-OTHER' }), researchOp), false);

    const privateAck = Object.assign({}, ack, { note_kind: PRIVATE_KIND, changed: false });
    assert.equal(handler.isResult(privateAck, privateOp), true);

    const conflict = { work_id: 'W-1', note_kind: RESEARCH_KIND, code: 'REVISION_CONFLICT',
        current_revision: 3, current_bytes: 10, requested_bytes: 12 };
    assert.equal(handler.isResult(conflict, researchOp), true);
    assert.equal(handler.isResult(Object.assign({ current_value: 'secret' }, conflict), researchOp),
        false, 'a conflict must not carry the body');
    assert.equal(handler.isResult(Object.assign({ current_preview: 'secret' }, conflict), researchOp),
        false);
    assert.deepEqual(handler.terminal(conflict).conflict, {
        code: 'REVISION_CONFLICT', current_revision: 3, current_bytes: 10, requested_bytes: 12 });

    const future = { work_id: 'W-1', note_kind: PRIVATE_KIND, code: 'FUTURE_REVISION',
        current_revision: 0, current_bytes: 0, requested_bytes: 1 };
    assert.equal(handler.isResult(future, privateOp), true);
    assert.equal(handler.isResult({ work_id: 'W-1', note_kind: RESEARCH_KIND,
        code: 'ENTITY_NOT_FOUND' }, researchOp), true);
    assert.equal(handler.isResult({ work_id: 'W-1', note_kind: RESEARCH_KIND, code: 'NOPE' },
        researchOp), false);
}

async function coalescingFor(operation, kindLabel) {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    globalThis.prksSync = { store };
    const save = text => store.saveWorkNote('W-1', operation, text, observed('A', 0));
    const rowsOf = async () => noteRows(await store.listOperations(), operation, 'W-1');

    /* A -> B is one intent naming B. */
    const first = await save('B');
    assert.equal((await rowsOf()).length, 1, kindLabel + ' A->B');
    assert.equal((await rowsOf())[0].payload.text, 'B');
    assert.equal((await rowsOf())[0].base_revision, 0);

    /* A -> B -> C is ONE intent naming C. Two rows sharing one base would
     * send B, advance the revision, and make C conflict with an edit the
     * user had already replaced. */
    await save('C');
    let rows = await rowsOf();
    assert.equal(rows.length, 1, kindLabel + ' A->B->C is one row');
    assert.equal(rows[0].payload.text, 'C');
    assert.equal(rows[0].base_revision, 0);
    assert.notEqual(rows[0].op_id, first.op_id, 'a rewritten intent is a new id');

    /* The same desired value keeps the row rather than minting a second op_id. */
    const before = rows[0].op_id;
    const again = await save('C');
    rows = await rowsOf();
    assert.equal(rows.length, 1, kindLabel + ' duplicate desired value');
    assert.equal(rows[0].op_id, before);
    assert.equal(again.op_id, before);

    /* A -> B -> A is not two changes; it is none. */
    await save('A');
    assert.equal((await rowsOf()).length, 0, kindLabel + ' A->B->A cancels');

    /* A POSSIBLY SENT row is immutable. */
    await save('B');
    const claimed = (await rowsOf())[0];
    await store.updateOperationSyncState(claimed.op_id, { status: 'pending', last_error: 'x' });
    await store.claimOperation(claimed.op_id);
    await assert.rejects(() => save('D'), e => e.prksLocalStoreCode === 'scope_busy');
    rows = await rowsOf();
    assert.equal(rows.length, 1, kindLabel + ' immutable after first attempt');
    assert.equal(rows[0].payload.text, 'B', 'the sent intent is untouched');

    await store.updateOperationSyncState(claimed.op_id, { status: 'conflict',
        server_result: { code: 'REVISION_CONFLICT', current_revision: 7,
            current_bytes: 1, requested_bytes: 1 } });
    await assert.rejects(() => save('E'), e => e.prksLocalStoreCode === 'scope_busy');
    assert.equal((await rowsOf())[0].payload.text, 'B', kindLabel + ' conflict stays');

    delete globalThis.prksSync;
}

async function scopesDoNotBlockEachOther() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await store.saveWorkNote('W-1', RESEARCH, 'R-B', observed('A', 0));
    const research = (await store.listOperations()).find(r => r.operation === RESEARCH);
    await store.claimOperation(research.op_id);
    await store.saveWorkNote('W-1', PRIVATE, 'P-B', observed('A', 0));
    const rows = await store.listOperations();
    assert.equal(noteRows(rows, RESEARCH, 'W-1').length, 1);
    assert.equal(noteRows(rows, PRIVATE, 'W-1').length, 1, 'Private still saves while Research syncs');
    assert.equal(noteRows(rows, PRIVATE, 'W-1')[0].payload.text, 'P-B');

    await assert.rejects(
        () => store.saveWorkNote('W-1', RESEARCH, 'R-C', observed('A', 0)),
        e => e.prksLocalStoreCode === 'scope_busy');
    await store.saveWorkNote('W-1', PRIVATE, 'P-C', observed('A', 0));
    assert.equal(noteRows(await store.listOperations(), PRIVATE, 'W-1')[0].payload.text, 'P-C');
}

async function byteLimits() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const researchLimit = globalThis.PRKS_LOCAL_WORK_RESEARCH_NOTE_BYTES;
    const privateLimit = globalThis.PRKS_LOCAL_WORK_PRIVATE_NOTE_BYTES;
    assert.equal(researchLimit, 32 * 1024 * 1024);
    assert.equal(privateLimit, 64 * 1024);
    assert.equal(globalThis.PRKS_MAX_RESEARCH_NOTE_BYTES, researchLimit);
    assert.equal(globalThis.PRKS_MAX_PRIVATE_NOTE_BYTES, privateLimit);

    const overPrivate = 'p'.repeat(privateLimit + 1);
    await assert.rejects(
        () => store.saveWorkNote('W-1', PRIVATE, overPrivate, observed('', 0)),
        e => e.prksLocalStoreCode === 'payload_too_large');

    const atPrivate = 'q'.repeat(privateLimit);
    const savedPrivate = await store.saveWorkNote('W-1', PRIVATE, atPrivate, observed('', 0));
    assert.equal(savedPrivate.payload.text.length, privateLimit);

    /* Research uses its own 32 MiB cap, not the generic 64 KiB envelope cap.
     * A body just over 64 KiB must save. */
    const overGeneric = 'r'.repeat(64 * 1024 + 1);
    const savedResearch = await store.saveWorkNote('W-1', RESEARCH, overGeneric, observed('', 0));
    assert.equal(savedResearch.payload.text.length, 64 * 1024 + 1);

    await assert.rejects(() => store.enqueueOperation({
        operation: RESEARCH, entity_type: 'work', entity_id: 'W-2',
        payload: { text: overGeneric, extra: 'x'.repeat(1024) }, base_revision: 0,
    }), e => e.prksLocalStoreCode === 'payload_too_large',
        'the allowance belongs to an exact shape');

    await assert.rejects(
        () => store.saveWorkNote('W-1', RESEARCH, 'B', { revision: 0 }),
        e => e.prksLocalStoreCode === 'invalid_base',
        'observed must carry the acknowledged value, not revision alone');
}

async function mutationTestAtoBtoA() {
    const src = fs.readFileSync(path.join(__dirname, '../../frontend/js/local-store.js'), 'utf8');
    const needle = 'if (text === observed.value) { setResult(null); return; }';
    assert.ok(src.includes(needle), 'cancel-to-base check must exist to mutation-test');
    const mutated = src.replace(needle, '/* mutated: no cancel to observed.value */');
    assert.notEqual(mutated, src);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prks-mutated-note-store-'));
    const tmp = path.join(tmpDir, 'local-store.js');
    fs.writeFileSync(tmp, mutated, { mode: 0o600 });
    try {
        const { createPrksLocalStore: createMutated } = require(tmp);
        const store = createMutated({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
        await store.saveWorkNote('W-1', RESEARCH, 'B', observed('A', 0));
        await store.saveWorkNote('W-1', RESEARCH, 'A', observed('A', 0));
        const rows = noteRows(await store.listOperations(), RESEARCH, 'W-1');
        assert.equal(rows.length, 1, 'without the cancel, A->B->A leaves an A operation');
        assert.equal(rows[0].payload.text, 'A');
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_e) { /* best-effort */ }
    }
}

/* ---- editor save path: enqueue selects acknowledged observed, not effective ---- */
function enqueueSelectsAcknowledgedObserved() {
    const works = fs.readFileSync(
        path.join(__dirname, '../../frontend/js/components/works.js'), 'utf8');
    const start = works.indexOf('function prksEnqueueWorkResearchNotesSave(');
    assert.ok(start >= 0, 'enqueue must exist');
    const end = works.indexOf('function prksFlushPendingWorkResearchNotes(', start);
    assert.ok(end > start, 'flush must follow enqueue');
    const body = works.slice(start, end);
    assert.ok(body.includes("prksWorkNoteObserved(owner, 'work-research-note')"),
        'enqueue must measure against the acknowledged observed base');
    assert.ok(body.includes("prksSaveWorkNoteDurably(id, 'work-research-note', content, observed)"),
        'enqueue must pass that observed into the durable save');
    assert.ok(!body.includes('prksEffectiveNoteWork'),
        'enqueue must not derive observed from an already-effective Work');
    const flushStart = works.indexOf('function prksFlushPendingWorkResearchNotes(');
    const flushEnd = works.indexOf('\nwindow.prksEnqueueWorkResearchNotesSave', flushStart);
    assert.ok(flushEnd > flushStart, 'flush must be followed by its window export');
    const flushBody = works.slice(flushStart, flushEnd);
    assert.ok(flushBody.includes('prksEnqueueWorkResearchNotesSave(owner, id)'),
        'flush must hand off to the same enqueue path');
}

async function durableSaveThroughObservedBaseCancels() {
    /* Mirrors prksEnqueueWorkResearchNotesSave: editor text + prksWorkNoteObserved
     * → prksSaveWorkNoteDurably. Store-only coalescing is covered above; this
     * proves the acknowledged-base selection the editor path relies on. */
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    globalThis.prksSync = { store, changed() {} };
    const resources = {
        workNotesObserved: {
            research: { value: 'A', revision: 0 },
            private: { value: '', revision: 0 },
        },
    };
    const ctx = {
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    const observedOf = () => globalThis.prksWorkNoteObserved(ctx, RESEARCH_KIND);

    async function saveEditorText(text) {
        const result = await globalThis.prksSaveWorkNoteDurably(
            'W-1', RESEARCH_KIND, text, observedOf());
        assert.equal(result.code, 'saved', 'editor-path save of ' + JSON.stringify(text));
        return result;
    }

    const savedB = await saveEditorText('B');
    let rows = noteRows(await store.listOperations(), RESEARCH, 'W-1');
    assert.equal(rows.length, 1, 'A->B through durable save leaves one intent');
    assert.equal(rows[0].payload.text, 'B');
    assert.equal(savedB.opId, rows[0].op_id, 'the save reports the row holding exactly its body (#466)');
    assert.equal(observedOf().value, 'A',
        'pending B must not rewrite the acknowledged observed base');
    const effective = globalThis.prksEffectiveNoteWork(
        { id: 'W-1', text_content: 'A', private_notes: '' }, rows);
    assert.equal(effective.text_content, 'B');
    assert.notEqual(observedOf().value, effective.text_content,
        'observed stays on A while the overlay shows B');

    const savedA = await saveEditorText('A');
    rows = noteRows(await store.listOperations(), RESEARCH, 'W-1');
    assert.equal(rows.length, 0, 'A->B->A through acknowledged observed cancels');
    assert.equal(savedA.opId, null, 'nothing queued: no row id');

    /* Failure mode Codex called out: feeding the effective body as observed
     * makes editing back to A look like a new change. */
    const poison = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    await poison.saveWorkNote('W-1', RESEARCH, 'B', observed('A', 0));
    await poison.saveWorkNote('W-1', RESEARCH, 'A', observed('B', 0));
    const poisoned = noteRows(await poison.listOperations(), RESEARCH, 'W-1');
    assert.equal(poisoned.length, 1, 'effective-as-observed would leave an A operation');
    assert.equal(poisoned[0].payload.text, 'A');

    delete globalThis.prksSync;
}

function ensureWorksEnqueueLoaded() {
    if (typeof globalThis.prksEnqueueWorkResearchNotesSave === 'function') return;
    globalThis.window = globalThis;
    globalThis.prksNoteSave = require('../../frontend/js/note-save.js');
    if (!globalThis.document) {
        globalThis.document = {
            documentElement: { classList: { contains: () => false, toggle: () => {} } },
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
            removeEventListener: () => {},
            createElement: () => ({
                style: {},
                setAttribute: () => {},
                classList: { add: () => {}, remove: () => {}, contains: () => false },
            }),
        };
    }
    if (!globalThis.localStorage) {
        globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    }
    if (!globalThis.requestAnimationFrame) {
        globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };
    }
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = function () {
            this.observe = function () {};
            this.disconnect = function () {};
        };
    }
    require('../../frontend/js/sync-diagnostics.js');
    require('../../frontend/js/components/works.js');
    assert.equal(typeof globalThis.prksEnqueueWorkResearchNotesSave, 'function',
        'production enqueue must load under Node stubs');
}

async function enqueuePathAtoBtoACancels() {
    /* Production caller Codex/CodeRabbit asked for: editor context →
     * prksEnqueueWorkResearchNotesSave → pending returns to zero on A→B→A.
     * Keeps durableSaveThroughObservedBaseCancels (direct durable save) intact. */
    ensureWorksEnqueueLoaded();
    if (typeof globalThis.prksResetResearchDraftsForTest === 'function') {
        globalThis.prksResetResearchDraftsForTest();
    }
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    globalThis.prksSync = { store, changed() {} };

    let editorText = 'A';
    const notes = {
        editor: { value: () => editorText },
        workId: 'W-1',
    };
    const resources = {
        workNotes: notes,
        workNotesObserved: {
            research: { value: 'A', revision: 0 },
            private: { value: '', revision: 0 },
        },
        workNotesCanonical: { id: 'W-1', text_content: 'A', private_notes: '' },
    };
    const statusEl = { innerText: '', dataset: {} };
    const ctx = {
        timers: new Map(),
        tabId: 'notes-enqueue-cancel',
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
        getEntity: () => ({ id: 'W-1', text_content: 'A', private_notes: '' }),
        query: () => statusEl,
        setTimer(name, tid) { this.timers.set(name, tid); },
        clearTimer(name) {
            const tid = this.timers.get(name);
            if (tid) clearTimeout(tid);
            this.timers.delete(name);
        },
        isCurrent: () => true,
    };

    async function enqueueEditorText(text) {
        editorText = text;
        notes.editGeneration = (Number(notes.editGeneration) || 0) + 1;
        const promise = globalThis.prksEnqueueWorkResearchNotesSave(ctx, 'W-1');
        assert.ok(promise && typeof promise.then === 'function',
            'production enqueue must return the durable save promise');
        const result = await promise;
        assert.equal(result.code, 'saved', 'enqueue save of ' + JSON.stringify(text));
    }

    await enqueueEditorText('B');
    assert.equal(noteRows(await store.listOperations(), RESEARCH, 'W-1').length, 1,
        'enqueue A->B leaves one pending op');

    await enqueueEditorText('A');
    assert.equal(noteRows(await store.listOperations(), RESEARCH, 'W-1').length, 0,
        'enqueue A->B->A returns pending op count to zero');

    if (typeof globalThis.prksResetResearchDraftsForTest === 'function') {
        globalThis.prksResetResearchDraftsForTest();
    }
    delete globalThis.prksSync;
}

/* ---- #465: a scope_busy body is retried, never dropped or called saved ---- */
const STILL_SYNCING = 'Still syncing — wait or resolve the conflict in Diagnostics';

/** A TabContext-shaped owner for the production Research Notes save path:
 * generation, timers, cleanups and the `workNotes` slot behave like
 * tab-context.js so retry ownership is observable. */
async function leaveFlushSendsTheTextThatWaitsForItsTimer() {
    const h = await busyNoteHarness('timer-leave', { noA: true });
    h.type('Typed just now');
    assert.equal(h.ctx.timers.has('saveNotesTimeout'), true);
    globalThis.prksFlushPendingWorkResearchNotes(h.ctx);
    assert.equal(h.ctx.timers.has('saveNotesTimeout'), false);
    await until(() => h.session().state === 'committed', 'the flushed save to settle');
    assert.deepEqual((await h.rows()).map(r => r.payload.text), ['Typed just now']);
    h.done();
}

/* The page comes back to a file and reads the body from before the save it
 * made: the session keeps the saved text. */
function aRemountKeepsTheSavedReminderOverAnOlderRead() {
    loadFrontendFunctions('js/ui.js', ['prksEnsurePrivateNoteSession', 'prksPrivateNoteSessionCurrent', 'prksPrivateNoteSessionKey',
        'prksPrivateNoteRecoveryHook', 'prksPrivateNoteUnsaved', 'prksRememberUnsavedPrivateNote', 'prksTakeRememberedPrivateNote']);
    const family = { entityType: 'work', idField: 'workId', sessionSlot: 'note', holdsSlot: 'holds' };
    for (const [read, shown] of [['Before', 'Saved'], ['From another device', 'From another device']]) {
        const canonical = { id: 'W', private_notes: read, sources: { private: 'server' } };
        const ctx = { tabId: 'tab', generation: 2, ui: {}, getResource: key => (key === 'workNotesCanonical' ? canonical : null) };
        ctx.ui.note = Object.assign(globalThis.prksNoteSave.createNoteSave('Saved'), { entityType: 'work', entityId: 'W',
            ownerTabId: 'tab', ownerGeneration: 1, state: 'committed', dirty: false, retired: false, promise: null,
            latestSaveToken: 1, settledSaveToken: 1, settledBase: { value: 'Before', revision: 4 } });
        assert.equal(globalThis.prksEnsurePrivateNoteSession(family, ctx, 'W', read).text, shown);
    }
}

async function busyNoteHarness(tabId, options) {
    ensureWorksEnqueueLoaded();
    globalThis.prksResetResearchDraftsForTest();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const listeners = new Set();
    let saveCalls = 0;
    const realSave = store.saveWorkNote;
    store.saveWorkNote = function (...args) { saveCalls += 1; return realSave.apply(store, args); };
    globalThis.prksSync = {
        store,
        changed() {},
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    };
    let editorText = 'A';
    /* Like prksStartNotesEditor's resource: state derives from the session; a case may pin a field. */
    const pinned = {};
    const derived = name => (name in pinned ? pinned[name]
        : globalThis.prksNoteSave.noteSaveView(ctx.ui.workResearchNoteSession)[name]);
    const notes = {
        workId: 'W-1',
        editor: { value: () => editorText },
        saveView: () => globalThis.prksNoteSave.noteSaveView(ctx.ui.workResearchNoteSession),
        get drafting() { return derived('drafting'); },
        set drafting(value) { pinned.drafting = value; },
        get pendingSave() { return derived('saving'); },
        set pendingSave(value) { pinned.saving = value; },
        get saveError() { return derived('error'); },
    };
    const resources = {
        workNotes: notes,
        workNotesObserved: {
            research: { value: '', revision: 0 },
            private: { value: '', revision: 0 },
        },
    };
    const statusEl = { innerText: '', dataset: {} };
    const cleanups = new Set();
    const ctx = {
        tabId,
        generation: 1,
        mounted: true,
        destroyed: false,
        timers: new Map(),
        ui: {},
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
        getEntity: () => ({ id: 'W-1' }),
        query: () => statusEl,
        isCurrent(generation) {
            if (this.destroyed || !this.mounted) return false;
            return typeof generation !== 'number' || generation === this.generation;
        },
        setTimer(name, tid) { this.clearTimer(name); this.timers.set(name, tid); },
        clearTimer(name) {
            const tid = this.timers.get(name);
            if (tid) clearTimeout(tid);
            this.timers.delete(name);
        },
        registerCleanup(fn) { cleanups.add(fn); return () => cleanups.delete(fn); },
        /* tab-context.js teardownRuntime: timers, the editor slot, cleanups. */
        teardown() {
            for (const name of Array.from(this.timers.keys())) this.clearTimer(name);
            delete resources.workNotes;
            const fns = Array.from(cleanups);
            cleanups.clear();
            fns.forEach(fn => fn());
        },
    };
    /* A was sent once and failed: attempted, so immutable in the store. By
     * default this session queued A itself; `foreignA` queues it as another
     * tab or pane would, straight into the shared store. */
    let a = null;
    if (options && options.noA) {
        /* No row: the test queues its own. */
    } else if (options && options.foreignA) {
        a = await store.saveWorkNote('W-1', RESEARCH, 'A', observed('', 0));
    } else {
        globalThis.prksWorkNotesMarkEdit(notes, 'W-1', 'A', ctx);
        assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(ctx, 'W-1')).code, 'saved');
        await until(() => ctx.ui.workResearchNoteSession.state === 'committed', 'A to settle');
        a = (await store.listOperations()).find(r => r.operation === RESEARCH);
        statusEl.innerText = '';
    }
    if (a) {
        await store.claimOperation(a.op_id);
        await store.updateOperationSyncState(a.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' });
    }
    const h = {
        store, ctx, notes, resources, statusEl, listeners, cleanups, a,
        saves: () => saveCalls,
        type(text) {
            editorText = text;
            /* prksStartNotesEditor's change handler: mark, then (re)arm the debounce. */
            globalThis.prksWorkNotesMarkEdit(notes, 'W-1', text, ctx);
            globalThis.prksScheduleWorkResearchNotesSave(ctx, 'W-1');
        },
        session: () => ctx.ui.workResearchNoteSession,
        emit(event) { Array.from(listeners).forEach(fn => fn(event || {})); },
        async rows() { return noteRows(await store.listOperations(), RESEARCH, 'W-1'); },
        /* sync-runtime: acknowledge, retire, then emit with the op. */
        async ack(row, revision) {
            await store.updateOperationSyncState(row.op_id, { status: 'acknowledged', last_error: null });
            await store.deleteAcknowledgedOperation(row.op_id);
            /* acceptAck advances the observed slot in place. */
            Object.assign(resources.workNotesObserved.research, { value: row.payload.text, revision });
            const event = { acknowledged: { code: 'ACKNOWLEDGED', server_revision: revision },
                operation: RESEARCH, op: row };
            return event;
        },
        async blockB() {
            h.type('A B');
            ctx.clearTimer('saveNotesTimeout');
            const result = await globalThis.prksEnqueueWorkResearchNotesSave(ctx, 'W-1');
            assert.equal(result.code, 'scope_busy', 'B is refused while attempted A holds the aggregate');
            await settle();
        },
        done() {
            ctx.teardown();
            globalThis.prksResetResearchDraftsForTest();
            delete globalThis.prksSync;
        },
    };
    return h;
}

/* A corrective body adopted into a clean editor (#1450 review): the tab's
 * clean committed session for the old text gives way, so a remount reads the
 * new body; a session with typing keeps the editor's base. */
async function adoptedBodyRetiresTheCleanSession() {
    {
        const h = await busyNoteHarness('adopt-clean');
        const entry = h.session();
        assert.equal(entry.state, 'committed');
        assert.equal(globalThis.prksResearchNotesAdoptBody(h.ctx, 'W-1', 'other'), false,
            'a session holding other text is kept');
        assert.equal(h.session(), entry);
        assert.equal(globalThis.prksResearchNotesAdoptBody(h.ctx, 'W-1', 'A'), true,
            'the clean session for the shown text gives way');
        assert.equal(h.session(), null, 'and is no longer the tab session');
        /* Once A is acknowledged (no pending overlay), a remount reads B. */
        const pending = globalThis.prksPendingWorkNoteText;
        globalThis.prksPendingWorkNoteText = (_id, _kind, server) => server;
        try {
            assert.equal(globalThis.prksResearchNotesTextForWork('W-1', 'B', h.ctx), 'B',
                'a remount does not bring the old text back');
        } finally {
            globalThis.prksPendingWorkNoteText = pending;
        }
        h.done();
    }
    {
        const h = await busyNoteHarness('adopt-typing');
        h.type('A B');
        const entry = h.session();
        assert.equal(globalThis.prksResearchNotesAdoptBody(h.ctx, 'W-1', 'A B'), false,
            'a session with typing keeps its base');
        assert.equal(h.session(), entry);
        h.done();
    }
}

/* The same, end to end (#1450 review): a corrective ACK re-read through
 * prksBindWorkNotesSync replaces the body in the mounted clean editor, and
 * the tab session is retired, so a remount shows the new body. */
/* #1599: another tab sent a row and relayed its ACK. It moves this owner's
 * base only when this owner queued the row, or when the clean editor shows
 * its body; any other tab keeps its base, so its stale edit is refused. */
async function relayedAckMovesOnlyItsOwnersBase() {
    const cases = [
        ['own row, clean editor', {}, true],
        ['own row, still typing', { drafting: true, shown: 'A and more' }, true],
        ['own row, save settling', { pendingSave: true }, true],
        ['own row, superseded revision', { held: 5 }, false],
        ['own row, ACK for another Work', { otherWork: true }, false],
        ["other tab's row, clean editor showing it", { foreign: true }, true],
        ["other tab's row, editor shows other text", { foreign: true, shown: 'other text' }, false],
        ["other tab's row, typing", { foreign: true, drafting: true }, false],
        ["other tab's row, save settling", { foreign: true, pendingSave: true }, false],
    ];
    for (const [label, setup, accepted] of cases) {
        const h = await busyNoteHarness('relay-' + label, { foreignA: !!setup.foreign });
        try {
            h.ctx.getEntity = () => ({ id: 'W-1', text_content: 'A', private_notes: null });
            const held = setup.held || 0;
            h.resources.workNotesObserved.research = { value: '', revision: held, source: 'server' };
            if (setup.shown !== undefined) h.notes.editor = { value: () => setup.shown };
            h.notes.drafting = !!setup.drafting;
            h.notes.pendingSave = !!setup.pendingSave;
            globalThis.prksBindWorkNotesSync(h.ctx);
            const op = setup.otherWork ? Object.assign({}, h.a, { entity_id: 'W-2' }) : h.a;
            h.emit({ relayed: { operation: RESEARCH, op,
                acknowledged: { code: 'ACKNOWLEDGED', work_id: op.entity_id, server_revision: 3 } } });
            await settle();
            const slot = h.resources.workNotesObserved.research;
            assert.deepEqual([slot.value, slot.revision], accepted ? ['A', 3] : ['', held], label);
        } finally {
            h.done();
        }
    }
}

/* #1599: the relayed ACK lands while the save that queued the row is still
 * reading the queue, and that read still finds the row. The ACK is the
 * evidence: the base moves and the status says saved. */
async function relayedAckDuringSettlementIsKept() {
    const h = await busyNoteHarness('relay-settling', { noA: true });
    try {
        h.ctx.getEntity = () => ({ id: 'W-1', text_content: 'B', private_notes: null });
        h.resources.workNotesObserved.research = { value: '', revision: 0, source: 'server' };
        globalThis.prksBindWorkNotesSync(h.ctx);
        let queued = false;
        let relayed = false;
        const save = h.store.saveWorkNote;
        h.store.saveWorkNote = async function (...args) {
            const row = await save.apply(h.store, args);
            queued = true;
            return row;
        };
        const list = h.store.listOperations;
        h.store.listOperations = async function () {
            const rows = await list.call(h.store);
            const row = queued && !relayed && rows.find(r => r.operation === RESEARCH);
            if (row) {
                relayed = true;
                h.emit({ relayed: { operation: RESEARCH, op: row,
                    acknowledged: { code: 'ACKNOWLEDGED', work_id: 'W-1', server_revision: 1 } } });
            }
            return rows;
        };
        h.notes.editor = { value: () => 'B' };
        globalThis.prksWorkNotesMarkEdit(h.notes, 'W-1', 'B', h.ctx);
        assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'saved');
        await until(() => h.session() && h.session().state === 'committed', 'B to settle');
        assert.ok(relayed, 'the ACK landed while the save read the queue');
        const slot = h.resources.workNotesObserved.research;
        assert.deepEqual([slot.value, slot.revision], ['B', 1], 'the base is the acknowledged revision');
        assert.equal(h.statusEl.innerText, 'All changes saved');
    } finally {
        h.done();
    }
}

/* sync-runtime writes an acknowledgement, then tells the page, then removes the row. */
async function aSaveBeforeThePageHearsTheAckWaitsForIt() {
    const h = await busyNoteHarness('ack-not-heard');
    try {
        await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null, server_revision: 1 });
        h.type('A B');
        h.ctx.clearTimer('saveNotesTimeout');
        assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'scope_busy');
        await settle();
        const event = await h.ack(h.a, 1);
        h.emit(event);
        await until(() => h.session().state === 'committed', 'the newer text to be queued');
        assert.deepEqual((await h.rows()).map(r => [r.payload.text, r.base_revision]), [['A B', 1]],
            'the newer text is measured against the save before it');
    } finally {
        h.done();
    }
}

async function correctiveAckReplacesTheMountedNote() {
    const h = await busyNoteHarness('corrective-remount');
    let shown = 'A';
    h.notes.editor = { value: text => (text === undefined ? shown : (shown = text)) };
    const work = { id: 'W-1', text_content: 'older', private_notes: null };
    h.ctx.getEntity = () => work;
    h.resources.workNotesObserved.research = { value: 'older', revision: 0, source: 'server' };
    h.resources.workNotesCanonical = { id: 'W-1', text_content: 'older', private_notes: '',
        sources: { research: 'server' } };
    const reads = [];
    globalThis.prksOfflineReadEntity = async (kind, _id, _path, options) => {
        reads.push([kind, options && options.requestPolicy && options.requestPolicy.dedupe]);
        return { value: { id: 'W-1', text_content: 'B', private_notes: null,
            research_note_revision: 2, private_note_revision: 0 }, source: 'server' };
    };
    try {
        globalThis.prksBindWorkNotesSync(h.ctx);
        const entry = h.session();
        assert.equal(entry && entry.state, 'committed', 'a clean committed session for A');
        /* sync-runtime: acknowledge and retire A, then emit with the op. */
        await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null });
        await h.store.deleteAcknowledgedOperation(h.a.op_id);
        h.emit({ acknowledged: { code: 'ACKNOWLEDGED', work_id: 'W-1', server_revision: 1 },
            operation: RESEARCH, op: h.a });
        await settle();
        assert.deepEqual(reads.map(r => r[0]), ['work'], 'the unproven ACK is re-read');
        assert.equal(shown, 'B', 'the mounted clean editor shows the server body');
        assert.equal(work.text_content, 'B');
        assert.deepEqual([h.resources.workNotesObserved.research.value,
            h.resources.workNotesObserved.research.revision], ['B', 2], 'at the revision read with it');
        assert.equal(h.session(), null, 'the clean session for A is retired');
        assert.equal(globalThis.prksResearchNotesTextForWork('W-1', 'B', h.ctx), 'B',
            'a remount shows B, not the retired A');
    } finally {
        delete globalThis.prksOfflineReadEntity;
        h.done();
    }
}

async function scopeBusyBodyRetriesAfterBlockingSaveSettles() {
    const h = await busyNoteHarness('busy-retry');
    await h.blockB();
    assert.equal(h.session().state, 'blocked', 'B stays an unsaved draft, not a dead error');
    assert.equal(h.session().text, 'A B');
    assert.equal(h.notes.saveError, false);
    assert.equal(h.notes.drafting, true, 'the tab status keeps showing an unsaved draft');
    assert.equal(h.statusEl.innerText, STILL_SYNCING);
    assert.ok(h.ctx.timers.has('researchNotesBusyRetry'), 'a fallback retry is armed on the owner');
    assert.deepEqual((await h.rows()).map(r => r.payload.text), ['A'], 'B never entered the queue');

    /* A sync event while A is still occupying the aggregate does not resend. */
    const savesBefore = h.saves();
    h.emit();
    await settle();
    assert.equal(h.saves(), savesBefore, 'no retry while the earlier row is unsettled');

    /* A recovers and acknowledges. No further keystroke. */
    const ackA = await h.ack(h.a, 1);
    assert.equal(globalThis.prksResearchNotesSyncEventStatus(h.ctx, h.notes, ackA), null,
        'an acknowledgement of A never reads as All changes saved while B is the editor body');
    h.emit(ackA);
    await until(() => h.session().state === 'committed', 'the retried save to settle');
    const rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A B'],
        'B is enqueued once A settles, without another edit');
    assert.equal(rows[0].base_revision, 1, 'B is measured against A\'s acknowledged revision');
    assert.equal(h.session().state, 'committed');
    assert.equal(h.statusEl.innerText, 'Waiting to sync', 'B is queued, not yet saved');
    assert.equal(h.ctx.timers.has('researchNotesBusyRetry'), false, 'the retry timer is gone');
    assert.equal(h.listeners.size, 0, 'the retry subscription is gone');

    const ackB = await h.ack(rows[0], 2);
    assert.equal(globalThis.prksResearchNotesSyncEventStatus(h.ctx, h.notes, ackB), 'All changes saved',
        'saved once the acknowledged body is the editor body');
    h.done();
}

async function ackOfOlderBodyNeverPaintsSaved() {
    const h = await busyNoteHarness('busy-ack-older');
    /* No session at all: the editor body alone decides. */
    h.type('A B');
    h.ctx.clearTimer('saveNotesTimeout');
    globalThis.prksResetResearchDraftsForTest();
    const ackA = await h.ack(h.a, 1);
    assert.equal(globalThis.prksResearchNotesSyncEventStatus(h.ctx, h.notes, ackA), null,
        'ack of A while the editor shows A B is not All changes saved');
    h.type('A');
    h.ctx.clearTimer('saveNotesTimeout');
    assert.equal(globalThis.prksResearchNotesSyncEventStatus(h.ctx, h.notes, ackA), null,
        'a drafting session is not saved even when its text matches');
    h.done();
}

async function leaveFlushSendsBlockedBodyWithoutTimer() {
    const h = await busyNoteHarness('busy-leave');
    await h.blockB();
    assert.equal(h.ctx.timers.has('saveNotesTimeout'), false, 'no debounce timer remains');
    /* A settles with no sync event reaching this owner. */
    await h.ack(h.a, 1);
    globalThis.prksFlushPendingWorkResearchNotes(h.ctx);
    await until(() => h.session().state === 'committed', 'the flushed save to settle');
    assert.deepEqual((await h.rows()).map(r => r.payload.text), ['A B'],
        'leaving flushes the blocked body');
    assert.equal(h.ctx.timers.has('researchNotesBusyRetry'), false);
    assert.equal(h.listeners.size, 0);
    h.done();
}

async function blockedRetryKeepsItsBaseOverAForeignRefresh() {
    /* A same-Work refresh rebuilds the observed base from a newer body C
     * another device wrote after A. The retry must not send B against C's
     * revision (a silent overwrite); it keeps the base B was refused against,
     * so the server reports the conflict. */
    const h = await busyNoteHarness('busy-foreign-refresh');
    await h.blockB();
    assert.deepEqual(h.session().blockedBase, { value: '', revision: 0 });
    await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null });
    await h.store.deleteAcknowledgedOperation(h.a.op_id);
    h.resources.workNotesObserved = {
        research: { value: 'C', revision: 2 },
        private: { value: '', revision: 0 },
    };
    h.emit();
    await until(() => h.session().state === 'committed', 'the retried save after a refresh');
    const rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A B']);
    assert.equal(rows[0].base_revision, 0, 'B keeps the base it was refused against, not C\'s');
    h.done();
}

async function refreshedBaseCountsOnlyForThisSessionsOwnBlockingSave() {
    const retire = async (h, row) => {
        await h.store.updateOperationSyncState(row.op_id, { status: 'acknowledged', last_error: null });
        await h.store.deleteAcknowledgedOperation(row.op_id);
    };
    const refreshTo = (h, value, revision) => {
        h.resources.workNotesObserved = {
            research: { value, revision },
            private: { value: '', revision: 0 },
        };
    };

    /* The blocking row A is another tab's (this session never queued it).
     * Another runtime acknowledges it, then a same-Work refresh rebuilds the
     * base as {A, 1}. B must not go out against r1: that would silently
     * replace A, which this owner never saw. It keeps r0, so the server
     * reports the conflict. */
    let h = await busyNoteHarness('busy-foreign-blocking-refresh', { foreignA: true });
    await h.blockB();
    await retire(h, h.a);
    refreshTo(h, 'A', 1);
    h.emit();
    await until(() => h.session().state === 'committed', 'the retried save after a refresh');
    let rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A B']);
    assert.equal(rows[0].base_revision, 0, 'another tab\'s A never becomes B\'s base through a refresh');
    h.done();

    /* Two panes in one runtime: pane 2 owns attempted A, this pane owns
     * blocked B. A's acknowledgement in this runtime advances this pane's
     * observed slot in place (acceptAck runs for every same-Work owner). B
     * still keeps r0 and becomes a conflict rather than replacing A. */
    h = await busyNoteHarness('busy-foreign-blocking-ack', { foreignA: true });
    await h.blockB();
    const foreignAck = await h.ack(h.a, 1);
    h.emit(foreignAck);
    await until(() => h.session().state === 'committed', 'the retried save after a foreign ack');
    rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A B']);
    assert.equal(rows[0].base_revision, 0, 'another pane\'s acknowledged A never becomes B\'s base');
    h.done();

    /* This session queued A itself; the same refresh is then A's own advance. */
    h = await busyNoteHarness('busy-own-blocking-refresh');
    await retire(h, h.a);
    h.type('A2');
    h.ctx.clearTimer('saveNotesTimeout');
    assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'saved');
    await until(() => h.session().state === 'committed', 'A2 to settle');
    const [a2] = await h.rows();
    await h.store.claimOperation(a2.op_id);
    await h.store.updateOperationSyncState(a2.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' });
    h.type('A2 B');
    h.ctx.clearTimer('saveNotesTimeout');
    assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'scope_busy');
    await retire(h, a2);
    refreshTo(h, 'A2', 1);
    h.emit();
    await until(() => h.session().state === 'committed', 'the retried save after an own refresh');
    rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A2 B']);
    assert.equal(rows[0].base_revision, 1, 'this session\'s own A2 advanced the base');
    h.done();
}

async function ownPredecessorIsRecognizedWithoutRacesOrStaleHistory() {
    /* A acknowledges right after B's refusal, before any other work: no
     * queue read is needed to recognise A as B's own predecessor. */
    let h = await busyNoteHarness('busy-own-ack-race');
    h.type('A B');
    h.ctx.clearTimer('saveNotesTimeout');
    const refused = globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1');
    const ackA = await h.ack(h.a, 1);
    assert.equal((await refused).code, 'scope_busy');
    h.emit(ackA);
    await until(() => h.session().state === 'committed', 'the retried save after an immediate ack');
    let rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['A B']);
    assert.equal(rows[0].base_revision, 1, 'B goes out at A\'s revision');
    h.done();

    /* Stale history: this session queued A long ago from {'', 0}. Later the
     * base is C/r2 and B is blocked behind another pane's row that also says
     * A. That row's acknowledgement must not let the old own A authorise
     * rebasing B. */
    h = await busyNoteHarness('busy-own-stale-history');
    await h.ack(h.a, 1);
    h.resources.workNotesObserved = {
        research: { value: 'C', revision: 2 },
        private: { value: '', revision: 0 },
    };
    const foreign = await h.store.saveWorkNote('W-1', RESEARCH, 'A', observed('C', 2));
    await h.store.claimOperation(foreign.op_id);
    await h.store.updateOperationSyncState(foreign.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' });
    h.type('C B');
    h.ctx.clearTimer('saveNotesTimeout');
    assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'scope_busy');
    await settle();
    assert.equal(h.session().ownQueuedText, 'A');
    const foreignAck = await h.ack(foreign, 3);
    h.emit(foreignAck);
    await until(() => h.session().state === 'committed', 'the retried save after a foreign ack');
    rows = await h.rows();
    assert.deepEqual(rows.map(r => r.payload.text), ['C B']);
    assert.equal(rows[0].base_revision, 2, 'an older own A from another base never authorises a rebase');
    h.done();
}

async function ownProvenanceSurvivesANewerSaveDuringSettlement() {
    /* B's save starts while A's settlement is still in its pending scan, so
     * A is no longer the session's latest save when it settles. A must still
     * count as B's own predecessor. */
    const h = await busyNoteHarness('busy-own-overtaken', { foreignA: true });
    await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null });
    await h.store.deleteAcknowledgedOperation(h.a.op_id);
    globalThis.prksResetResearchDraftsForTest();
    /* Hold A's post-save pending scan open until B has been refused. */
    const realRefresh = globalThis.prksRefreshPendingWorkNotes;
    let releaseScan;
    const scanHeld = new Promise(resolve => { releaseScan = resolve; });
    globalThis.prksRefreshPendingWorkNotes = async function () {
        await scanHeld;
        return realRefresh();
    };
    h.type('A');
    h.ctx.clearTimer('saveNotesTimeout');
    const savingA = globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1');
    assert.equal((await savingA).code, 'saved');
    assert.equal(h.session().state, 'saving', 'A has not settled yet');
    const [a] = await h.rows();
    await h.store.claimOperation(a.op_id);
    await h.store.updateOperationSyncState(a.op_id, { status: 'pending', last_error: 'Sync failed; retry scheduled.' });
    h.type('A B');
    h.ctx.clearTimer('saveNotesTimeout');
    assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'scope_busy');
    globalThis.prksRefreshPendingWorkNotes = realRefresh;
    releaseScan();
    await until(() => h.session().state === 'blocked', 'B to be blocked');
    assert.equal(h.session().ownQueuedText, 'A');
    const ackA = await h.ack(a, 1);
    h.emit(ackA);
    await until(() => h.session().state === 'committed', 'the retried save');
    const rows = await h.rows();
    assert.equal(rows[0].base_revision, 1, 'B goes out at A\'s revision');
    h.done();
}

async function aNewEditorSaysOnlyWhatIsProvenOfItsText() {
    const h = await busyNoteHarness('new-editor');
    const paint = async function (text) {
        h.statusEl.innerText = '';
        Object.defineProperty(h.statusEl, 'textContent', { configurable: true, get() { return this.innerText; } });
        h.notes.editor.value = () => text;
        await globalThis.prksPaintResearchNotesQueueForTest(h.ctx, h.notes, 1);
        return h.statusEl.innerText;
    };
    h.resources.workNotesCanonical = { id: 'W-1', text_content: '' };
    assert.equal(await paint('A'), globalThis.prksUnsentStatus(await h.rows()), 'the shown body waits');
    assert.equal(await paint('A B'), '', 'the queue holds another body than the shown one');

    /* The change is taken back: the queue is empty, and the server still holds the old body. */
    await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null });
    await h.store.deleteAcknowledgedOperation(h.a.op_id);
    assert.equal(await paint('A'), '', 'an empty queue does not prove a save');
    h.resources.workNotesCanonical.text_content = 'A';
    assert.equal(await paint('A'), 'All changes saved');

    h.ctx.ui.workResearchNoteSession.state = 'error';
    assert.equal(await paint('A'), 'Error saving changes');
    h.done();
}

async function blockedRevertToTheStaleBaseIsNeverReadAsSaved() {
    /* B reverts to the base text while another pane's or tab's A blocks it.
     * Re-sent against that unchanged base, the store would drop B as a
     * no-op and nothing would reach the server, which now holds A. B must
     * stay explicitly unsaved, never All changes saved. */
    for (const viaAck of [true, false]) {
        const h = await busyNoteHarness(viaAck ? 'busy-revert-ack' : 'busy-revert-elsewhere', { foreignA: true });
        h.type('');
        h.ctx.clearTimer('saveNotesTimeout');
        assert.equal((await globalThis.prksEnqueueWorkResearchNotesSave(h.ctx, 'W-1')).code, 'scope_busy');
        await settle();
        const savesBefore = h.saves();
        if (viaAck) {
            h.emit(await h.ack(h.a, 1));
        } else {
            await h.store.updateOperationSyncState(h.a.op_id, { status: 'acknowledged', last_error: null });
            await h.store.deleteAcknowledgedOperation(h.a.op_id);
            h.emit();
        }
        await until(() => h.session().state === 'error', 'B to be left unsaved');
        assert.equal(h.saves(), savesBefore, 'no store no-op is taken as a save');
        assert.deepEqual(await h.rows(), []);
        assert.equal(h.notes.saveError, true);
        assert.notEqual(h.statusEl.innerText, 'All changes saved');
        assert.match(h.statusEl.innerText, /^Not saved/);
        assert.equal(h.listeners.size, 0);
        h.done();
    }
}

async function aStaleWorksBlockedSettlementLeavesTheLiveRetry() {
    /* This owner has a live blocked retry for W-1. A scope_busy settlement
     * for another Work (one this TabContext showed earlier) must not stop it. */
    const h = await busyNoteHarness('busy-stale-other-work');
    await h.blockB();
    assert.ok(h.ctx.timers.has('researchNotesBusyRetry'));
    globalThis.prksScheduleResearchNotesBusyRetryForTest(h.ctx, 'W-OTHER', { state: 'blocked' });
    assert.ok(h.ctx.timers.has('researchNotesBusyRetry'), 'the live W-1 retry keeps its timer');
    assert.equal(h.listeners.size, 1, 'and its subscription');
    /* Nor may a settlement for a session that is no longer this Work's. */
    globalThis.prksScheduleResearchNotesBusyRetryForTest(h.ctx, 'W-1', { state: 'blocked' });
    assert.ok(h.ctx.timers.has('researchNotesBusyRetry'), 'a replaced W-1 session keeps the live timer');
    assert.equal(h.listeners.size, 1, 'and the live subscription');
    /* A same-Work remount re-arms the live session on a blank status pane
     * and must keep disclosing that B is unsaved. */
    h.statusEl.innerText = '';
    globalThis.prksScheduleResearchNotesBusyRetryForTest(h.ctx, 'W-1', h.session());
    assert.equal(h.statusEl.innerText, STILL_SYNCING, 'the remounted status still says B is unsaved');
    assert.equal(h.listeners.size, 1, 're-arming replaces the retry, not adds one');
    /* The surviving retry still sends B once A settles. */
    h.emit(await h.ack(h.a, 1));
    await until(() => h.session().state === 'committed', 'the retried save to settle');
    assert.deepEqual((await h.rows()).map(r => r.payload.text), ['A B'], 'B is enqueued after A settles');
    assert.equal(h.ctx.timers.has('researchNotesBusyRetry'), false);
    assert.equal(h.listeners.size, 0);
    h.done();
}

async function busyRetryIsOwnerScoped() {
    /* Cold release / destroy: teardown stops timer and subscription. */
    let h = await busyNoteHarness('busy-teardown');
    await h.blockB();
    assert.equal(h.listeners.size, 1);
    assert.equal(h.cleanups.size, 1, 'the retry registers one owner cleanup');
    h.ctx.teardown();
    h.ctx.mounted = false;
    assert.equal(h.listeners.size, 0, 'teardown stops the retry subscription');
    assert.equal(h.ctx.timers.size, 0, 'teardown clears the retry timer');
    let ack = await h.ack(h.a, 1);
    const savesAfterTeardown = h.saves();
    h.emit(ack);
    await settle();
    assert.equal(h.saves(), savesAfterTeardown, 'a released owner never sends');
    h.done();

    /* Generation change (route to another Work in the same tab). */
    h = await busyNoteHarness('busy-generation');
    await h.blockB();
    h.ctx.generation += 1;
    ack = await h.ack(h.a, 1);
    const savesAfterGeneration = h.saves();
    h.emit(ack);
    await settle();
    assert.equal(h.saves(), savesAfterGeneration, 'an older generation does not retry into the new one');
    assert.equal(h.listeners.size, 0, 'the stale retry stops itself');
    assert.equal(h.cleanups.size, 0, 'and unregisters its cleanup');
    h.done();

    /* A newer edit takes over: the debounce owns the newest body. */
    h = await busyNoteHarness('busy-newer-edit');
    await h.blockB();
    h.type('A B C');
    assert.equal(h.listeners.size, 0, 'a new edit stops the busy retry');
    assert.equal(h.ctx.timers.has('researchNotesBusyRetry'), false);
    assert.ok(h.ctx.timers.has('saveNotesTimeout'), 'the ordinary debounce is armed');
    h.done();

    /* The editor slot disposed (warm park keeps it; a cold dispose does not). */
    h = await busyNoteHarness('busy-disposed');
    await h.blockB();
    delete h.resources.workNotes;
    ack = await h.ack(h.a, 1);
    const savesAfterDispose = h.saves();
    h.emit(ack);
    await settle();
    assert.equal(h.saves(), savesAfterDispose, 'no editor, no retry: an empty body is never sent');
    assert.equal(h.listeners.size, 0);
    h.done();
}

async function reconciliation() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    await cache.putEntity('work', 'W-1', {
        id: 'W-1', title: 'Paper', text_content: 'A', private_notes: 'P',
        research_note_revision: 1, private_note_revision: 2,
    });
    await cache.putEntity('concept', 'C-1', { id: 'C-1', name: 'Old' });
    await cache.putList('concepts:index', [{ id: 'C-1', name: 'Old' }], '');
    await cache.putEntity('argument', 'A-1', { id: 'A-1', name: 'Arg' });
    await cache.putList('arguments:index', [{ id: 'A-1', name: 'Arg' }], '');
    await cache.putEntity('research-graph-core', 'snapshot', { nodes: [], edges: [] });
    await cache.putEntity('research-graph-people', 'snapshot', { nodes: [], edges: [] });
    const offline = createPrksOfflineRuntime({
        store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); },
    });

    const researchOp = { operation: RESEARCH, entity_id: 'W-1', payload: { text: 'B [[concept:New]]' },
        ...readOrder.operation() };
    const researchAck = { work_id: 'W-1', note_kind: RESEARCH_KIND, code: 'ACKNOWLEDGED',
        changed: true, server_revision: 2, value_omitted: true };
    const conceptsBefore = offline.currentDomainGeneration('concepts');
    const argumentsBefore = offline.currentDomainGeneration('arguments');
    const graphBefore = offline.currentDomainGeneration('research-graph-core');
    const peopleGraphBefore = offline.currentDomainGeneration('research-graph-people');
    assert.equal(await offline.reconcileWorkNote(researchAck, researchOp), true);
    assert.equal((await cache.getEntity('work', 'W-1')).value.text_content, 'B [[concept:New]]');
    assert.equal((await cache.getEntity('work', 'W-1')).value.private_notes, 'P',
        'a Research ACK must not rewrite Private Notes');
    assert.equal((await cache.getEntity('work', 'W-1')).value.research_note_revision, 2);
    assert.equal((await cache.getEntity('work', 'W-1')).value.private_note_revision, 2,
        'a Research ACK patches only its own revision');
    assert.ok(offline.currentDomainGeneration('concepts') > conceptsBefore);
    assert.ok(offline.currentDomainGeneration('arguments') > argumentsBefore);
    assert.ok(offline.currentDomainGeneration('research-graph-core') > graphBefore);
    assert.ok(offline.currentDomainGeneration('research-graph-people') > peopleGraphBefore);

    const privateOp = { operation: PRIVATE, entity_id: 'W-1', payload: { text: 'Q' }, ...readOrder.operation() };
    const privateAck = { work_id: 'W-1', note_kind: PRIVATE_KIND, code: 'ACKNOWLEDGED',
        changed: true, server_revision: 3, value_omitted: true };
    const conceptsMid = offline.currentDomainGeneration('concepts');
    const argumentsMid = offline.currentDomainGeneration('arguments');
    const graphMid = offline.currentDomainGeneration('research-graph-core');
    const peopleGraphMid = offline.currentDomainGeneration('research-graph-people');
    /* Dispatch through the production handler + wrapper, not offline.reconcile*
     * directly. createPrksOfflineRuntime({}) owns the default root wrappers, so
     * rebind them to this scenario's runtime for the duration of the ACK. */
    const prevPrivate = globalThis.prksOfflineReconcilePrivateNote;
    const prevResearch = globalThis.prksOfflineReconcileWorkNote;
    globalThis.prksOfflineReconcilePrivateNote = (result, op) =>
        offline.reconcilePrivateNote(result, op);
    globalThis.prksOfflineReconcileWorkNote = (result, op) =>
        offline.reconcileWorkNote(result, op);
    try {
        assert.equal(
            await globalThis.prksNoteSyncHandler.reconcile(privateAck, privateOp),
            true,
            'Private ACK must travel through prksNoteSyncHandler.reconcile');
    } finally {
        globalThis.prksOfflineReconcilePrivateNote = prevPrivate;
        globalThis.prksOfflineReconcileWorkNote = prevResearch;
    }
    assert.equal((await cache.getEntity('work', 'W-1')).value.private_notes, 'Q');
    assert.equal((await cache.getEntity('work', 'W-1')).value.text_content, 'B [[concept:New]]');
    assert.equal((await cache.getEntity('work', 'W-1')).value.private_note_revision, 3);
    assert.equal((await cache.getEntity('work', 'W-1')).value.research_note_revision, 2);
    assert.equal(offline.currentDomainGeneration('concepts'), conceptsMid,
        'a Private ACK must not fence Concepts');
    assert.equal(offline.currentDomainGeneration('arguments'), argumentsMid);
    assert.equal(offline.currentDomainGeneration('research-graph-core'), graphMid);
    assert.equal(offline.currentDomainGeneration('research-graph-people'), peopleGraphMid);

    /* An older acknowledgement must not move the base backwards. */
    await offline.reconcileWorkNote(
        Object.assign({}, researchAck, { server_revision: 1, changed: false }), researchOp);
    assert.equal((await cache.getEntity('work', 'W-1')).value.research_note_revision, 2);

    /* Same-revision no-op vs stale convergence: both ACK with
     * changed=false. Only the second must fence, because this device's
     * derived caches may still be from the older body it observed. */
    async function researchAckFence(workId, baseRevision, serverRevision) {
        const cacheN = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
        await cacheN.putEntity('work', workId, { id: workId, text_content: 'Same',
            research_note_revision: serverRevision, private_note_revision: 0 });
        await cacheN.putEntity('concept', 'C-old', { id: 'C-old', name: 'Old' });
        await cacheN.putList('concepts:index', [{ id: 'C-old', name: 'Old' }], '');
        await cacheN.putEntity('argument', 'A-old', { id: 'A-old', name: 'Arg' });
        await cacheN.putList('arguments:index', [{ id: 'A-old', name: 'Arg' }], '');
        await cacheN.putEntity('research-graph-core', 'snapshot', { nodes: [], edges: [] });
        await cacheN.putEntity('research-graph-people', 'snapshot', { nodes: [], edges: [] });
        const runtime = createPrksOfflineRuntime({
            store: cacheN, window: null,
            prksRequest: async () => { throw new Error('no reads'); },
        });
        const before = {
            concepts: runtime.currentDomainGeneration('concepts'),
            arguments: runtime.currentDomainGeneration('arguments'),
            graph: runtime.currentDomainGeneration('research-graph-core'),
            peopleGraph: runtime.currentDomainGeneration('research-graph-people'),
        };
        assert.equal(await runtime.reconcileWorkNote({
            work_id: workId, note_kind: RESEARCH_KIND, code: 'ACKNOWLEDGED',
            changed: false, server_revision: serverRevision, value_omitted: true,
        }, {
            operation: RESEARCH, entity_id: workId, payload: { text: 'Same' },
            base_revision: baseRevision,
        }), true);
        return {
            runtime,
            before,
            after: {
                concepts: runtime.currentDomainGeneration('concepts'),
                arguments: runtime.currentDomainGeneration('arguments'),
                graph: runtime.currentDomainGeneration('research-graph-core'),
                peopleGraph: runtime.currentDomainGeneration('research-graph-people'),
            },
        };
    }

    const sameRev = await researchAckFence('W-same', 4, 4);
    assert.equal(sameRev.after.concepts, sameRev.before.concepts,
        'a current-revision no-op does not fence Concepts');
    assert.equal(sameRev.after.arguments, sameRev.before.arguments,
        'a current-revision no-op does not fence Arguments');
    assert.equal(sameRev.after.graph, sameRev.before.graph,
        'a current-revision no-op does not fence Graph');
    assert.equal(sameRev.after.peopleGraph, sameRev.before.peopleGraph,
        'a current-revision no-op does not fence People Graph');

    const stale = await researchAckFence('W-stale', 3, 4);
    assert.ok(stale.after.concepts > stale.before.concepts,
        'stale convergence fences Concepts');
    assert.ok(stale.after.arguments > stale.before.arguments,
        'stale convergence fences Arguments');
    assert.ok(stale.after.graph > stale.before.graph,
        'stale convergence fences Graph');
    assert.ok(stale.after.peopleGraph > stale.before.peopleGraph,
        'stale convergence fences People Graph');
}


async function guardedCarriedReminderCancellation() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const base = observed('V', 4);
    const rows = async () => noteRows(await store.listOperations(), PRIVATE, 'W-1')
        .filter(row => row.status !== 'acknowledged');
    const cancel = text => store.saveWorkNote('W-1', PRIVATE, 'V', base, { cancelPendingText: text });

    /* Missing predecessor is not proof of an unchanged value. */
    await assert.rejects(cancel('X'), e => e.prksLocalStoreCode === 'stale_handoff');
    assert.equal((await rows()).length, 0);

    /* Also exercise the acknowledged tombstone, not merely an empty store.
     * An ACK must not be confused with a still-cancelable pending row. */
    const acknowledged = await store.saveWorkNote('W-1', PRIVATE, 'X', base);
    await store.updateOperationSyncState(acknowledged.op_id, {
        status: 'acknowledged', server_revision: 5, server_result: null,
    });
    await assert.rejects(cancel('X'), e => e.prksLocalStoreCode === 'stale_handoff');
    const persistedAck = await store.getOperation(acknowledged.op_id);
    assert.equal(persistedAck.status, 'acknowledged');
    assert.equal(persistedAck.payload.text, 'X');
    assert.equal((await rows()).length, 0);

    /* While X is never-sent, reverting to V cancels X atomically. */
    await store.deleteAcknowledgedOperation(acknowledged.op_id);
    await store.saveWorkNote('W-1', PRIVATE, 'X', base);
    await assert.rejects(cancel('foreign'), e => e.prksLocalStoreCode === 'stale_handoff');
    assert.equal((await rows())[0].payload.text, 'X', 'a foreign row is never removed');
    const cancelled = await cancel('X');
    assert.equal(cancelled, null);
    assert.equal((await rows()).length, 0, 'the never-sent row was cancelled');

    /* Once claimed, X may be on the server and cancellation must not hide it. */
    await store.saveWorkNote('W-1', PRIVATE, 'X', base);
    const attempted = (await rows())[0];
    await store.claimOperation(attempted.op_id);
    await assert.rejects(cancel('X'), e => e.prksLocalStoreCode === 'scope_busy');
    assert.equal((await rows()).length, 1, 'the attempted row stays immutable');
}

function committedPrivateAckProofIsExactAndBounded() {
    const listeners = [];
    globalThis.prksSync = { subscribe(fn) { listeners.push(fn); return () => {}; } };
    const ctx = {
        destroyed: false, tabId: 'ack-proof',
        registerCleanup() {},
        getEntity() { return null; },
    };
    globalThis.prksBindWorkNotesSync(ctx);
    const emit = event => listeners.forEach(fn => fn(event));
    const op = {
        op_id: 'own-ack-1', operation: PRIVATE, entity_id: 'W-1',
        base_revision: 4, payload: { text: 'X' },
    };
    const ack = {
        code: 'ACKNOWLEDGED', work_id: 'W-1',
        note_kind: PRIVATE_KIND, server_revision: 5,
    };
    emit({ op, acknowledged: ack });
    const proof = globalThis.prksAcknowledgedWorkPrivateNote('own-ack-1');
    assert.deepEqual(proof, { entityId: 'W-1', baseRevision: 4, revision: 5 });
    proof.revision = 900;
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('own-ack-1').revision, 5,
        'callers cannot modify the saved acknowledgement');
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('other-op'), null);

    emit({ op: Object.assign({}, op, { op_id: 'foreign', entity_id: 'W-2' }),
        acknowledged: ack });
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('foreign'), null,
        'foreign Work bodies cannot borrow this acknowledgement');
    emit({ op: Object.assign({}, op, { op_id: 'research', operation: RESEARCH }),
        acknowledged: ack });
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('research'), null);
    emit({ op: Object.assign({}, op, { op_id: 'old-revision' }),
        acknowledged: Object.assign({}, ack, { server_revision: 3 }) });
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('old-revision'), null);

    /* Only the most recent 64 valid receipts are kept. Evicted proof must
     * be absent, so a carried edit falls back to its original safe base. */
    for (let i = 1; i <= 65; i += 1) {
        emit({ op: Object.assign({}, op, { op_id: 'bounded-' + i }),
            acknowledged: ack });
    }
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('own-ack-1'), null,
        'oldest receipt is evicted when the map is bounded');
    assert.equal(globalThis.prksAcknowledgedWorkPrivateNote('bounded-1'), null,
        'the 65th new ACK evicts the first new receipt');
    assert.deepEqual(globalThis.prksAcknowledgedWorkPrivateNote('bounded-65'),
        { entityId: 'W-1', baseRevision: 4, revision: 5 },
        'newest ACK remains available');
    delete globalThis.prksSync;
}


/* The Work reminder remount gate is a synchronous decision over a committed
 * same-tab session and a canonical server read. The previous Chromium check
 * launched an entire browser but supplied only synthetic JavaScript objects,
 * so exercise the same shipped production predicate beside ACK coverage. */
function committedReminderRemountRequiresExactEvidence() {
    const guard = globalThis.prksWorkPrivateNoteNeedsCommittedHandoff;
    assert.equal(typeof guard, 'function', 'production Work note guard exported');
    const family = {entityType: 'work'};
    const saved = {
        entityId: 'W', ownerTabId: 'tab',
        state: 'committed', retired: false, dirty: false,
        promise: null, latestSaveToken: 1, settledSaveToken: 1,
        text: 'locally queued X',
        settledBase: {value: 'previous V', revision: 4},
    };
    function probe(options = {}) {
        const own = key => Object.prototype.hasOwnProperty.call(options, key);
        const session = {...saved, ...(options.session || {})};
        const ctx = {tabId: own('tabId') ? options.tabId : 'tab',
            getResource: key => {
                if (key === 'workNotesCanonical') return own('canonical')
                    ? options.canonical : {
                        id: 'W',
                        private_notes: own('canonicalText') ? options.canonicalText : 'previous V',
                        sources: {private: own('source') ? options.source : 'server'},
                    };
                if (key === 'workNotesObserved') return own('observed')
                    ? options.observed : {
                        private: {revision: own('revision') ? options.revision : 5},
                    };
                return null;
            },
        };
        return guard(own('family') ? options.family : family,
            session, ctx, own('id') ? options.id : 'W',
            own('displayed') ? options.displayed : 'previous V',
            !!options.carried);
    }
    const cases = [
        ['previous server body is stale after same-tab save', {}, true],
        ['painted pending overlay must survive remount', {displayed:'locally queued X'}, true],
        ['canonical confirms same text: nothing to hand off',
            {canonicalText:'locally queued X'}, false],
        ['foreign newer canonical body is not overwritten',
            {canonicalText:'foreign B', revision:6, displayed:'foreign B'}, false],
        ['revision newer than settled ACK is authoritative', {revision:7}, false],
        ['non-server cache is not proof', {source:'cache'}, false],
        ['inflight save cannot be treated as committed', {session:{promise:{}}}, false],
        ['failed save retains draft status, never a committed handoff',
            {session:{state:'error',dirty:true}}, false],
        ['unsettled token cannot be carried', {session:{settledSaveToken:0}}, false],
        ['missing settled base is unsafe', {session:{settledBase:null}}, false],
        ['other tab does not inherit proof', {session:{ownerTabId:'elsewhere'}}, false],
        ['Folder notes do not use Work handoff', {family:{entityType:'folder'}}, false],
        ['carried recovery draft owns its text', {carried:true}, false],
        ['retired session does not own a handoff', {session:{retired:true}}, false],
        ['dirty session does not own a handoff', {session:{dirty:true}}, false],
        ['wrong Work entity is not the owner', {session:{entityId:'W-other'}}, false],
        ['canonical Work identity must match', {canonical:{id:'W-other',
            private_notes:'previous V',sources:{private:'server'}}}, false],
        ['missing server canonical cannot prove stale read', {canonical:null}, false],
        ['missing canonical source cannot prove stale read', {canonical:{
            id:'W',private_notes:'previous V'}}, false],
        ['wrong painted text is not reused', {displayed:'unrelated text'}, false],
        ['future save token is not settled',
            {session:{latestSaveToken:2,settledSaveToken:1}}, false],
        ['invalid negative base revision', {session:{settledBase:{
            value:'previous V', revision:-1}}}, false],
        ['unknown revision cannot disprove a known stale read', {revision:null}, true],
        ['equal revision remains safely within the handoff fence', {revision:4}, true],
        ['base plus one is the latest allowable revision', {revision:5}, true],
        ['base plus two is not safe', {revision:6}, false],
    ];
    for (const [name, options, expected] of cases) {
        assert.equal(probe(options), expected, name);
    }
    // Mutation control: if a caller erases the same-tab gate, this negative
    // case must fail. Both session and current tab must match.
    assert.equal(probe({tabId:'foreign'}), false,
        'a foreign current tab cannot inherit another session');
}

/* Real Work private-reminder session save-selection boundary. The former E2E
 * invoked it through page.evaluate with a stubbed enqueue and fabricated ACK
 * receipts, so it proved pure base-selection rules, not a browser boundary.
 * Test the shipped ui.js implementation here, alongside the actual ACK-receipt
 * creation and 64-record bound already covered above. */
async function privateReminderHandoffRequiresExactAckProof() {
    const ui = fs.readFileSync(path.join(__dirname, '../../frontend/js/ui.js'), 'utf8');
    const marker = 'async function prksSaveWorkPrivateNoteForSession(';
    const start = ui.indexOf(marker);
    assert.notEqual(start, -1, 'shipped private-reminder session save boundary must exist');
    assert.equal(ui.indexOf(marker, start + marker.length), -1,
        'do not silently pick one of two private-reminder implementations');
    const end = ui.indexOf('\n}', start);
    assert.notEqual(end, -1, 'session save boundary must have a closing brace');
    const shipped = ui.slice(start, end + 2);
    const newSave = (observed, enqueue, receiptLookup) =>
        new Function('prksEnsureWorkNotesBase', 'prksWorkNoteObserved',
            'prksSaveWorkNoteDurably', 'prksAcknowledgedWorkPrivateNote',
            shipped + '\nreturn prksSaveWorkPrivateNoteForSession;')(
            async () => { throw Error('a known observed base should not be fetched'); },
            observed, enqueue, receiptLookup);
    const entityId = 'W-proof-scope';
    const handoff = {value: 'V', revision: 4};
    const good = {entityId, baseRevision: 4, revision: 5};
    const old = {value: 'V', revision: 4};
    const confirmed = {value: 'X', revision: 5};
    const cases = [
        {name: 'absent ACK', receipt: null, expected: old},
        {name: 'foreign Work', receipt: {...good, entityId: 'W-foreign'}, expected: old},
        {name: 'wrong base revision', receipt: {...good, baseRevision: 3}, expected: old},
        {name: 'future base revision', receipt: {...good, baseRevision: 6}, expected: old},
        {name: 'ACK revision rolls back', receipt: {...good, revision: 3}, expected: old},
        {name: 'negative revision', receipt: {...good, revision: -1}, expected: old},
        {name: 'fractional revision', receipt: {...good, revision: 5.5}, expected: old},
        {name: 'string revision', receipt: {...good, revision: '5'}, expected: old},
        {name: 'missing ACK revision', receipt: {entityId, baseRevision: 4}, expected: old},
        {name: 'missing handoff text', receipt: good, handoffText: null, expected: old},
        {name: 'matching ACK', receipt: good, expected: confirmed},
        {name: 'matching later ACK', receipt: {...good, revision: 8},
            expected: {value: 'X', revision: 8}},
        {name: 'equal but valid ACK revision', receipt: {...good, revision: 4},
            expected: {value: 'X', revision: 4}},
        {name: 'wrong session owner', receipt: good,
            entityOverride: 'W-foreign', expected: old, shouldLookup: false},
        {name: 'no queued op ID', receipt: good,
            opId: null, expected: old, shouldLookup: false},
        {name: 'no session', receipt: good,
            noSession: true, expected: old, shouldLookup: false},
    ];
    for (const test of cases) {
        const writes = [], lookups = [];
        const observed = (_ctx, kind) => {
            assert.equal(kind, PRIVATE_KIND);
            return old;
        };
        const save = newSave(
            observed,
            async (workId, kind, text, source, options) => {
                writes.push({workId, kind, text, source, options});
                return {code: 'saved', opId: null};
            },
            opId => { lookups.push(opId); return test.receipt; },
        );
        const session = test.noSession ? null : {
            entityId: test.entityOverride || entityId,
            handoffBase: {...handoff},
            handoffText: Object.prototype.hasOwnProperty.call(test, 'handoffText')
                ? test.handoffText : 'X',
            settledOpId: Object.prototype.hasOwnProperty.call(test, 'opId')
                ? test.opId : 'original-op',
        };
        const editor = {
            ctx: {ui: {workPrivateNoteSession: session},
                getEntity: () => null, getResource: () => null},
        };
        const result = await save(editor, entityId, 'Y');
        assert.deepEqual(result.base, test.expected,
            test.name + ': next save must pin the correct base');
        assert.deepEqual(result.result, {code: 'saved', opId: null},
            test.name + ': return durable enqueue result');
        assert.deepEqual(writes, [{
            workId: entityId, kind: PRIVATE_KIND, text: 'Y',
            source: test.expected, options: null,
        }], test.name + ': exact durable-save inputs');
        assert.deepEqual(lookups, test.shouldLookup === false ? [] : ['original-op'],
            test.name + ': only this session op may supply ACK proof');

        // A revert to old V must carry special cancellation provenance only
        // when no valid acknowledgement shows the previous X was committed.
        // Otherwise the revert is a real edit from X, not a stale-base no-op.
        writes.length = 0;
        const reverted = await save(editor, entityId, 'V');
        const acked = test.expected.value === 'X';
        assert.deepEqual(reverted.base, test.expected, test.name + ': revert base');
        assert.deepEqual(writes, [{
            workId: entityId, kind: PRIVATE_KIND, text: 'V',
            source: test.expected,
            options: !acked && session && session.entityId === entityId
                ? {cancelPendingText: session.handoffText} : null,
        }], test.name + ': revert cancellation vs acknowledged edit');
    }
}

/* #1491: a remount onto an unsettled row reads a newer server revision. The
 * edit base stays at the row's base_revision, while the server revision still
 * rejects that row's late ACK as superseded. */
async function unsettledRowPinsTheEditBaseNotTheAckGuard() {
    const listeners = [];
    const saved = [];
    const row = { op_id: 'late-b', operation: RESEARCH, entity_type: 'work', entity_id: 'W-Q',
        status: 'syncing', base_revision: 1, payload: { text: 'B' }, created_at: new Date(0).toISOString() };
    globalThis.prksSync = {
        subscribe(fn) { listeners.push(fn); return () => {}; },
        changed() {},
        store: {
            listOperations: async () => [row],
            saveWorkNote: async (_id, _op, text, base) => { saved.push([text, base]); return { op_id: 'next' }; },
        },
    };
    const reads = [];
    const offered = [];
    globalThis.prksTakeNewerResearchNote = (_ctx, id, base) => { offered.push([id, base.value]); };
    globalThis.prksOfflineReadEntity = async (kind) => {
        reads.push(kind);
        return { value: { work_id: 'W-Q', research_note_revision: 3, private_note_revision: 0 }, source: 'server' };
    };
    const resources = {};
    const work = { id: 'W-Q', text_content: 'C', private_notes: null, research_note_revision: 3, private_note_revision: 0 };
    const ctx = {
        destroyed: false, tabId: 'pinned-edit', generation: 1,
        registerCleanup() {},
        getEntity: () => work,
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    try {
        await globalThis.prksEnsureWorkNotesBase(ctx, work);
        const slot = resources.workNotesObserved.research;
        assert.deepEqual([slot.value, slot.revision, slot.editRevision], ['C', 3, 1],
            'the server revision stays; the edit base is the row\'s');

        globalThis.prksBindWorkNotesSync(ctx);
        reads.length = 0;
        listeners.forEach(fn => fn({ op: row, operation: RESEARCH,
            acknowledged: { code: 'ACKNOWLEDGED', work_id: 'W-Q', server_revision: 2 } }));
        await settle();
        assert.equal(work.text_content, 'C', 'the late ACK of B is superseded by revision 3');
        assert.deepEqual([slot.value, slot.revision, slot.editRevision], ['C', 3, 1]);
        assert.deepEqual(reads, [], 'a superseded ACK needs no corrective read');
        assert.deepEqual(offered, [['W-Q', 'B']], 'a pane that still shows B takes the newer note');

        await globalThis.prksSaveWorkNoteDurably('W-Q', RESEARCH_KIND, 'B and more', slot);
        assert.deepEqual(saved, [['B and more', { value: 'C', revision: 1 }]],
            'the next save conflicts instead of overwriting revision 3');
    } finally {
        delete globalThis.prksSync;
        delete globalThis.prksTakeNewerResearchNote;
        delete globalThis.prksOfflineReadEntity;
    }
}

/* #2926: the answer to B comes when revision 3 is known. A pane that shows B
 * takes revision 3, also when another tab sent B or revision 3 says B again:
 * its next edit must not start at the base of B. */
async function aLateAnswerOffersTheNewerNote() {
    const cases = [
        ['own save', 'acknowledged', RESEARCH, 'C', true],
        ['own Reminders', 'acknowledged', PRIVATE, 'C', true],
        ["another tab's Reminders", 'relayed', PRIVATE, 'C', true],
        ['the newer note says the same', 'acknowledged', RESEARCH, 'B', true],
        ['the newer Reminders say the same', 'relayed', PRIVATE, 'B', true],
        ['the same text and no base held', 'acknowledged', RESEARCH, 'B', false],
        ['the queue cannot be read', 'acknowledged', RESEARCH, 'C', false, true],
    ];
    for (const [label, sent, operation, newer, taken, unreadable] of cases) {
        const listeners = [];
        const op = { op_id: 'late', operation, entity_type: 'work', entity_id: 'W-L',
            status: 'syncing', base_revision: 1, payload: { text: 'B' }, created_at: new Date(0).toISOString() };
        globalThis.prksSync = {
            subscribe(fn) { listeners.push(fn); return () => {}; },
            changed() {},
            store: { listOperations: async () => (taken ? [op] : []) },
        };
        const offered = [];
        globalThis.prksTakeNewerResearchNote = (_ctx, _id, base) => { offered.push([RESEARCH, base.value]); };
        globalThis.prksTakeNewerReminders = (_ctx, _id, base) => { offered.push([PRIVATE, base.value]); };
        const resources = {};
        const work = { id: 'W-L', text_content: newer, private_notes: newer, research_note_revision: 3, private_note_revision: 3 };
        const ctx = {
            destroyed: false, tabId: 'late-' + label, generation: 1,
            registerCleanup() {},
            getEntity: () => work,
            getResource: key => resources[key],
            setResource: (key, value) => { resources[key] = value; },
        };
        try {
            await globalThis.prksEnsureWorkNotesBase(ctx, work);
            globalThis.prksBindWorkNotesSync(ctx);
            if (unreadable) globalThis.prksSync.store.listOperations = async () => { throw new Error('no queue'); };
            const answer = { op, operation, acknowledged: { code: 'ACKNOWLEDGED', work_id: 'W-L', server_revision: 2 } };
            listeners.forEach(fn => fn(sent === 'relayed' ? { relayed: answer } : answer));
            await settle();
            assert.deepEqual(offered, taken ? [[operation, 'B']] : [], label);
            assert.deepEqual([work.text_content, work.private_notes], [newer, newer], label + ': the newer note stays');
        } finally {
            delete globalThis.prksSync;
            delete globalThis.prksTakeNewerResearchNote;
            delete globalThis.prksTakeNewerReminders;
        }
    }
}

/* Another device wrote revision 4 of both notes. This device's cached Work
 * holds the bodies of revision 3, read with their revisions; the cached
 * notes-state holds revision 4 from a later read. The edit base is each
 * body with its own revision: a save conflicts instead of replacing
 * revision 4 unseen. */
async function aCachedBodyKeepsItsRevision() {
    const reads = [];
    globalThis.prksOfflineReadEntity = async (kind) => {
        reads.push(kind);
        return { value: { work_id: 'W-P', research_note_revision: 4, private_note_revision: 4 }, source: 'cache' };
    };
    const resources = {};
    const work = { id: 'W-P', text_content: 'R3', private_notes: 'P3',
        research_note_revision: 3, private_note_revision: 3 };
    const ctx = {
        destroyed: false, tabId: 'paired', generation: 1,
        registerCleanup() {},
        getEntity: () => work,
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    try {
        globalThis.prksRememberWorkNotesCanonical(ctx, work, 'cache');
        await globalThis.prksEnsureWorkNotesBase(ctx, work);
        const base = resources.workNotesObserved;
        assert.deepEqual([base.research.value, base.research.revision, base.private.value, base.private.revision],
            ['R3', 3, 'P3', 3], 'each body keeps the revision it was read with');
        const unpaired = { id: 'W-U', text_content: 'R', private_notes: 'P' };
        const ctx2 = { ...ctx, getEntity: () => unpaired };
        for (const key of Object.keys(resources)) delete resources[key];
        globalThis.prksRememberWorkNotesCanonical(ctx2, unpaired, 'cache');
        assert.equal(await globalThis.prksEnsureWorkNotesBase(ctx2, unpaired), null,
            'a body without its revision is no base');
    } finally {
        delete globalThis.prksOfflineReadEntity;
    }
}

/* A delayed ACK arrives before the pane has a base. The Work was read with a
 * newer revision of the same text: the ACK does not lower it. */
async function delayedAckKeepsTheReadRevision() {
    for (const [operation, body, revisionKey] of [
        [PRIVATE, 'private_notes', 'private_note_revision'],
        [RESEARCH, 'text_content', 'research_note_revision'],
    ]) {
        const listeners = [];
        globalThis.prksSync = { subscribe(fn) { listeners.push(fn); return () => {}; } };
        const resources = {};
        const work = { id: 'W-D', text_content: '', private_notes: '',
            research_note_revision: 0, private_note_revision: 0 };
        work[body] = 'same';
        work[revisionKey] = 4;
        const ctx = {
            destroyed: false, tabId: 'delayed', generation: 1,
            registerCleanup() {},
            getEntity: () => work,
            getResource: key => resources[key],
            setResource: (key, value) => { resources[key] = value; },
        };
        try {
            const canonical = globalThis.prksRememberWorkNotesCanonical(ctx, work, 'server');
            globalThis.prksBindWorkNotesSync(ctx);
            for (const listener of listeners) {
                listener({ acknowledged: { server_revision: 2 },
                    op: { operation, entity_id: 'W-D', op_id: 'op-d', payload: { text: 'same' },
                        ...readOrder.operation() } });
            }
            assert.deepEqual([work[revisionKey], canonical[revisionKey]], [4, 4], operation);
        } finally {
            delete globalThis.prksSync;
        }
    }
}

/* A save is acknowledged while the base of a mounted Work is still being
 * built (the queue read is pending). The published base holds the
 * acknowledged text and revision, not the copy taken before the read. */
async function ackDuringBaseInitialization() {
    const listeners = [];
    let release;
    const rows = new Promise(resolve => { release = resolve; });
    globalThis.prksSync = { subscribe(fn) { listeners.push(fn); return () => {}; },
        store: { listOperations: () => rows } };
    const resources = {};
    const work = { id: 'W-I', text_content: 'first', private_notes: '',
        research_note_revision: 1, private_note_revision: 0 };
    const ctx = {
        destroyed: false, tabId: 'init', generation: 1,
        registerCleanup() {},
        getEntity: () => work,
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    try {
        globalThis.prksRememberWorkNotesCanonical(ctx, work, 'server');
        globalThis.prksBindWorkNotesSync(ctx);
        const pending = globalThis.prksEnsureWorkNotesBase(ctx, { ...work });
        for (const listener of listeners) {
            listener({ acknowledged: { server_revision: 2 },
                op: { operation: RESEARCH, entity_id: 'W-I', op_id: 'op-i', payload: { text: 'accepted' },
                    ...readOrder.operation() } });
        }
        release([]);
        await pending;
        const base = resources.workNotesObserved.research;
        assert.deepEqual([base.value, base.revision], ['accepted', 2],
            'the base holds the acknowledged pair');
    } finally {
        delete globalThis.prksSync;
    }
}

/* The route renders the same Work again from a later server read. The
 * retained copy takes each note that the read holds at a higher revision,
 * body and revision together, and keeps a note it holds at a higher one. */
async function aLaterReadOfTheSameWorkAdvancesTheBase() {
    globalThis.prksSync = { subscribe() { return () => {}; }, store: { listOperations: async () => [] } };
    const resources = {};
    const ctx = {
        destroyed: false, tabId: 'refresh', generation: 1,
        registerCleanup() {},
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    try {
        globalThis.prksRememberWorkNotesCanonical(ctx, { id: 'W-R', text_content: 'one', private_notes: 'kept',
            research_note_revision: 1, private_note_revision: 7 }, 'cache');
        const later = { id: 'W-R', text_content: 'three', private_notes: 'older',
            research_note_revision: 3, private_note_revision: 6 };
        globalThis.prksRememberWorkNotesCanonical(ctx, later, 'server');
        const base = await globalThis.prksEnsureWorkNotesBase(ctx, later);
        assert.deepEqual([base.research.value, base.research.revision, base.research.source],
            ['three', 3, 'server'], 'the later read is the research base');
        assert.deepEqual([base.private.value, base.private.revision, base.private.source],
            ['kept', 7, 'cache'], 'a note held at a higher revision stays');
        globalThis.prksRememberWorkNotesCanonical(ctx, { id: 'W-R', text_content: 'three', private_notes: 'other',
            research_note_revision: 3, private_note_revision: 7 }, 'server');
        globalThis.prksRememberWorkNotesCanonical(ctx, { id: 'W-R', text_content: 'three', private_notes: 'kept',
            research_note_revision: 3, private_note_revision: 7 }, 'cache');
        assert.deepEqual([resources.workNotesCanonical.private_notes, resources.workNotesCanonical.sources.private],
            ['kept', 'cache'], 'a read with another body at the held revision changes nothing');
        globalThis.prksRememberWorkNotesCanonical(ctx, { id: 'W-R', text_content: 'three', private_notes: 'kept',
            research_note_revision: 3, private_note_revision: 7 }, 'server');
        assert.equal(resources.workNotesCanonical.sources.private, 'server',
            'a server read of the held pair verifies it');
        globalThis.prksRememberWorkNotesCanonical(ctx, { id: 'W-R', text_content: 'three', private_notes: 'kept',
            research_note_revision: 3, private_note_revision: 7 }, 'cache');
        assert.equal(resources.workNotesCanonical.sources.private, 'server', 'a cache read does not lower it');
    } finally {
        delete globalThis.prksSync;
    }
}

/* A Work is created and its note acknowledged while the base of the pane is
 * still being built for the pending create. The base keeps the acknowledged
 * revision; the other note, never acknowledged, starts at 0. */
async function ackDuringPendingCreateInitialization() {
    const listeners = [];
    let release;
    const rows = new Promise(resolve => { release = resolve; });
    globalThis.prksSync = { subscribe(fn) { listeners.push(fn); return () => {}; },
        store: { listOperations: () => rows } };
    const resources = {};
    const work = { id: 'W-P', text_content: 'draft', private_notes: '' };
    const ctx = {
        destroyed: false, tabId: 'pending', generation: 1,
        registerCleanup() {},
        getEntity: () => work,
        getResource: key => resources[key],
        setResource: (key, value) => { resources[key] = value; },
    };
    try {
        globalThis.prksRememberWorkNotesCanonical(ctx, work, 'pending-create');
        globalThis.prksBindWorkNotesSync(ctx);
        const pending = globalThis.prksEnsureWorkNotesBase(ctx, { ...work }, { pendingCreate: true });
        for (const listener of listeners) {
            listener({ acknowledged: { server_revision: 1 },
                op: { operation: RESEARCH, entity_id: 'W-P', op_id: 'op-p', payload: { text: 'accepted' },
                    ...readOrder.operation() } });
        }
        release([]);
        await pending;
        const base = resources.workNotesObserved;
        assert.deepEqual([base.research.value, base.research.revision, base.research.source],
            ['accepted', 1, 'server'], 'the base holds the acknowledged pair');
        assert.deepEqual([base.private.revision, base.private.source], [0, 'pending-create']);
    } finally {
        delete globalThis.prksSync;
    }
}

/* The cached Work holds each body with its revision. An ACK writes its text
 * and revision only when it is newer than the cached pair. */
async function ackPatchesTheCachedPair() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({
        store: cache, window: null,
        prksRequest: null,
    });
    await cache.putEntity('work', 'W-2', { id: 'W-2', title: 'Paper', text_content: 'R3', private_notes: 'P3',
        research_note_revision: 3, private_note_revision: 3 });
    const op = (operation, text) => ({ operation, entity_id: 'W-2', payload: { text }, ...readOrder.operation() });
    const ack = (kind, revision) => ({ work_id: 'W-2', note_kind: kind, code: 'ACKNOWLEDGED',
        changed: true, server_revision: revision, value_omitted: true });
    assert.equal(await offline.reconcileWorkNote(ack(RESEARCH_KIND, 3), op(RESEARCH, 'R3')), true);
    let work = (await cache.getEntity('work', 'W-2')).value;
    assert.deepEqual([work.text_content, work.research_note_revision], ['R3', 3],
        'an ACK no newer than the cached pair keeps it');
    assert.equal(await offline.reconcilePrivateNote(ack(PRIVATE_KIND, 5), op(PRIVATE, 'P5')), true);
    work = (await cache.getEntity('work', 'W-2')).value;
    assert.deepEqual([work.private_notes, work.private_note_revision, work.text_content, work.research_note_revision],
        ['P5', 5, 'R3', 3], 'a newer ACK writes its text with its revision; the other note keeps its pair');
    assert.equal(await offline.reconcilePrivateNote(ack(PRIVATE_KIND, 4), op(PRIVATE, 'P4')), true);
    work = (await cache.getEntity('work', 'W-2')).value;
    assert.deepEqual([work.private_notes, work.private_note_revision], ['P5', 5], 'an older ACK changes nothing');
    await cache.putEntity('work', 'W-3', { id: 'W-3', title: 'Old cache', text_content: 'R', private_notes: 'P' });
    const op3 = { operation: RESEARCH, entity_id: 'W-3', payload: { text: 'R2' }, ...readOrder.operation() };
    assert.equal(await offline.reconcileWorkNote({ ...ack(RESEARCH_KIND, 2), work_id: 'W-3' }, op3), true);
    assert.equal(await cache.getEntity('work', 'W-3'), null, 'a body without its revision is dropped');
}

async function main() {
    acknowledgedBase();
    committedReminderRemountRequiresExactEvidence();
    await privateReminderHandoffRequiresExactAckProof();
    handlerContract();
    enqueueSelectsAcknowledgedObserved();
    await coalescingFor(RESEARCH, 'Research');
    await coalescingFor(PRIVATE, 'Private');
    await guardedCarriedReminderCancellation();
    await scopesDoNotBlockEachOther();
    await aSaveBeforeThePageHearsTheAckWaitsForIt();
    await byteLimits();
    await mutationTestAtoBtoA();
    await durableSaveThroughObservedBaseCancels();
    await enqueuePathAtoBtoACancels();
    await adoptedBodyRetiresTheCleanSession();
    await scopeBusyBodyRetriesAfterBlockingSaveSettles();
    await ackOfOlderBodyNeverPaintsSaved();
    await leaveFlushSendsBlockedBodyWithoutTimer();
    await leaveFlushSendsTheTextThatWaitsForItsTimer();
    aRemountKeepsTheSavedReminderOverAnOlderRead();
    await busyRetryIsOwnerScoped();
    await blockedRetryKeepsItsBaseOverAForeignRefresh();
    await refreshedBaseCountsOnlyForThisSessionsOwnBlockingSave();
    await ownPredecessorIsRecognizedWithoutRacesOrStaleHistory();
    await ownProvenanceSurvivesANewerSaveDuringSettlement();
    await aNewEditorSaysOnlyWhatIsProvenOfItsText();
    await blockedRevertToTheStaleBaseIsNeverReadAsSaved();
    await aStaleWorksBlockedSettlementLeavesTheLiveRetry();
    await reconciliation();
    committedPrivateAckProofIsExactAndBounded();
    /* After the private ACK proof: the first bind owns that module's one
     * private-ACK subscription. */
    await correctiveAckReplacesTheMountedNote();
    await unsettledRowPinsTheEditBaseNotTheAckGuard();
    await aLateAnswerOffersTheNewerNote();
    await relayedAckMovesOnlyItsOwnersBase();
    await relayedAckDuringSettlementIsKept();
    await aCachedBodyKeepsItsRevision();
    await ackPatchesTheCachedPair();
    await ackDuringBaseInitialization();
    await delayedAckKeepsTheReadRevision();
    await aLaterReadOfTheSameWorkAdvancesTheBase();
    await ackDuringPendingCreateInitialization();
    console.log('All ' + checks + ' Work note checks passed');
}

main().catch(error => { console.error(error); process.exit(1); });
