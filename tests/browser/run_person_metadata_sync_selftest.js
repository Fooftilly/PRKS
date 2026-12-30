"use strict";
/* Person profile editing, end to end through the store and the coordinator.
 *
 * Three things this milestone has to get right and nothing else checks
 * cheaply: the conflict unit is one FIELD, an edit to a Person created on this
 * device is ORDERED behind that creation by the generic dependency mechanism,
 * and the effective profile a user sees is the acknowledged record plus their
 * own unsynchronized intent.
 */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const {
    operationFingerprint,
    loseOwnershipOnNextOperationsRead,
    loseOwnershipOnNextOperationsDelete,
    loseOwnershipOnNextOperationsPut,
    loseOwnershipWhenWriteCommits,
    runtimeForStore,
} = require('./lib/ownership_flip.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const reconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/sync-runtime.js');
require('../../frontend/js/person-state.js');
require('../../frontend/js/person-metadata-state.js');
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-role-state.js');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');
const tick = () => new Promise(resolve => setTimeout(resolve, 1));
async function settle() { for (let i = 0; i < 12; i++) await tick(); }

const newStore = () => createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });

function baseAt(revisions, values) {
    const base = {};
    globalThis.PRKS_PERSON_METADATA_FIELDS.forEach(function (name) {
        base[name] = {
            value: (values && values[name]) || '',
            revision: (revisions && revisions[name]) || 0,
        };
    });
    return base;
}

/* The base an editor that opened on this device's unsent edits passes. */
async function ownedBase(store, personId, base) {
    const out = Object.assign({}, base);
    (await store.listOperations())
        .filter(r => r.operation === 'SET_PERSON_METADATA_FIELD' && r.entity_id === personId &&
            r.status !== 'acknowledged')
        .forEach(function (r) {
            const field = r.payload.field;
            out[field] = Object.assign({}, out[field], {
                revision: r.base_revision, pending: r.payload.value, pendingOp: r.op_id,
            });
        });
    return out;
}

function fieldAck(op, revision) {
    return { code: 'ACKNOWLEDGED', person_id: op.entity_id, field: op.payload.field,
        changed: true, server_revision: revision, value_omitted: true };
}
function personAck(op) {
    return { code: 'ACKNOWLEDGED', person_id: op.entity_id, changed: true,
        person: { id: op.entity_id, first_name: 'Jane', last_name: 'Doe' } };
}

function runtimeFor(store, respond) {
    const handlers = {
        CREATE_PERSON: Object.assign({}, globalThis.prksPersonSyncHandler,
            { reconcile: async () => true }),
        SET_PERSON_METADATA_FIELD: Object.assign({}, globalThis.prksPersonMetadataSyncHandler,
            { reconcile: async () => true }),
    };
    return globalThis.createPrksSyncRuntime({ store, online: () => true, handlers,
        request: respond });
}

/* ---- one field is one conflict unit ---- */
async function fieldsAreIndependent() {
    const store = newStore();
    const written = await store.savePersonMetadataFields('P-1',
        { about: 'A philosopher', birth_date: '1815-12-10' },
        baseAt({ about: 4, birth_date: 9 }));
    assert.equal(written.length, 2, 'two decisions, two operations');
    const byField = new Map(written.map(op => [op.payload.field, op]));
    /* Each carries ITS OWN base. One profile-wide revision would tell two
     * devices that changed different things that they had disagreed. */
    assert.equal(byField.get('about').base_revision, 4);
    assert.equal(byField.get('birth_date').base_revision, 9);
    assert.equal(byField.get('about').entity_type, 'person');

    // A busy scope blocks its own field and nothing else.
    await store.updateOperationSyncState(byField.get('about').op_id, { status: 'syncing' });
    await assert.rejects(
        () => store.savePersonMetadataFields('P-1', { about: 'Changed again' },
            baseAt({ about: 4 })),
        e => e.prksLocalStoreCode === 'scope_busy');
    const other = await store.savePersonMetadataFields('P-1', { birth_date: '1815-12-11' },
        await ownedBase(store, 'P-1', baseAt({ birth_date: 9 })));
    assert.equal(other.length, 1, 'the rest of the form stays editable');
}

/* ---- two edits to one field are one intent ---- */
async function repeatedEditsCoalesce() {
    const store = newStore();
    await store.savePersonMetadataFields('P-1', { about: 'First' }, baseAt());
    await store.savePersonMetadataFields('P-1', { about: 'Second' },
        await ownedBase(store, 'P-1', baseAt()));
    const rows = (await store.listOperations())
        .filter(r => r.operation === 'SET_PERSON_METADATA_FIELD');
    assert.equal(rows.length, 1, 'a never-sent row is rewritten, not stacked');
    assert.equal(rows[0].payload.value, 'Second');

    /* Edited back to what the server already holds. A -> B -> A is not two
     * changes, it is none -- and leaving an operation behind would send the
     * server a write it does not need and a revision it would advance. */
    await store.savePersonMetadataFields('P-1', { about: '' },
        await ownedBase(store, 'P-1', baseAt()));
    assert.equal((await store.listOperations())
        .filter(r => r.operation === 'SET_PERSON_METADATA_FIELD').length, 0);
}

/* ---- an edit to a Person created here waits for that creation ---- */
async function editsFollowCreation() {
    const store = newStore();
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    /* The creation is still in flight, so the server has never heard of this
     * Person: every field IS at revision 0 -- known, not assumed. */
    const [edit] = await store.savePersonMetadataFields(created.entity_id,
        { about: 'Edited before it ever synchronized' }, baseAt());
    assert.deepEqual(edit.depends_on, [created.op_id],
        'ordered behind the creation by the GENERIC mechanism, not a hidden rule');
    /* The creation's payload is untouched. Folding the edit into it would
     * rewrite an envelope that may already be on the wire -- the one way to
     * apply it twice -- and would merge two decisions the user made
     * separately into one. */
    const stored = (await store.listOperations()).find(r => r.op_id === created.op_id);
    assert.equal(stored.payload.about, '');

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: true, status: 200, json: async () =>
            (body.operation === 'CREATE_PERSON' ? personAck(body) : fieldAck(body, 1)) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ['CREATE_PERSON', 'SET_PERSON_METADATA_FIELD'],
        'the Person exists on the server before anything edits them');
    assert.equal((await store.listOperations()).length, 0, 'and both retire');
}

/* ---- a creation the server refused takes its edits down visibly ---- */
async function aRefusedCreationBlocksItsEdits() {
    const store = newStore();
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const [edit] = await store.savePersonMetadataFields(created.entity_id,
        { about: 'Never reaches the server' }, baseAt());

    const sent = [];
    const runtime = runtimeFor(store, async (_path, options) => {
        const body = JSON.parse(options.body);
        sent.push(body.operation);
        return { ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) };
    });
    await runtime.wake();
    await settle();
    runtime.stop();
    assert.deepEqual(sent, ['CREATE_PERSON'], 'the edit is never attempted');
    const row = (await store.listOperations()).find(r => r.op_id === edit.op_id);
    assert.equal(row.status, 'conflict', 'and becomes a decision, not a permanent wait');
    assert.equal(row.server_result.code, 'DEPENDENCY_FAILED');

    /* And no NEW edit may be enqueued against that creation either: it would
     * be born unsendable. Refused in the terms the user was working in. */
    await assert.rejects(
        () => store.savePersonMetadataFields(created.entity_id, { about: 'Another try' },
            baseAt()),
        e => e.prksLocalStoreCode === 'dependency_failed' && /person/i.test(e.message));
}

/* ---- the effective profile: acknowledged plus unsynchronized intent ---- */
async function effectiveProfileComposes() {
    const store = newStore();
    await store.savePersonMetadataFields('P-1',
        { about: 'Pending biography' }, baseAt({}, { about: 'Server biography' }));
    await store.savePersonMetadataFields('P-1',
        { birth_date: '1815-12-10' }, baseAt());
    const ops = await store.listOperations();

    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace',
        about: 'Server biography', birth_date: '' };
    const effective = globalThis.prksEffectivePersonFields(cached, ops);
    assert.equal(effective.about, 'Pending biography');
    assert.equal(effective.birth_date, '1815-12-10', 'two fields compose');
    assert.equal(effective.last_name, 'Lovelace', 'and nothing else is touched');
    assert.equal(cached.about, 'Server biography',
        'the acknowledged record is never written through');

    // The same overlay reaches the catalogue rows the People index renders.
    const rows = globalThis.prksEffectivePersonRows(
        [{ id: 'P-1', about: 'Server biography' }, { id: 'P-2', about: 'Untouched' }], ops);
    assert.equal(rows[0].about, 'Pending biography');
    assert.equal(rows[1].about, 'Untouched');
}

/* ---- a rename reaches rows that only DISPLAY the name ---- */
async function pendingRenamesReachCreditRows() {
    const store = newStore();
    await store.savePersonMetadataFields('P-1',
        { last_name: 'Byron', about: 'Not a display field' }, baseAt());
    globalThis.prksSetPendingPersonNames(await store.listOperations());

    const roles = [
        { person_id: 'P-1', role_type: 'Author', first_name: 'Ada', last_name: 'Lovelace',
          about: 'ignored here' },
        { person_id: 'P-2', role_type: 'Editor', first_name: 'Grace', last_name: 'Hopper' },
    ];
    const patched = globalThis.prksApplyPendingPersonNames(roles);
    assert.equal(patched[0].last_name, 'Byron', 'the credit row shows the pending name');
    assert.equal(patched[0].first_name, 'Ada', 'and keeps what did not change');
    /* Only the NAME travels to these rows. A Work card, a Graph label and a
     * cached Argument source display nothing else from a profile, and copying
     * a biography into them would be inventing a read model. */
    assert.equal(patched[0].about, 'ignored here');
    assert.equal(patched[1].last_name, 'Hopper', 'other people are untouched');
    /* Rows nobody renamed come back as the SAME array. The overlay runs on
     * every card render, and allocating a new one each time would make every
     * consumer's identity check report a change that did not happen. */
    const untouched = [{ person_id: 'P-9', last_name: 'Hopper' }];
    assert.equal(globalThis.prksApplyPendingPersonNames(untouched), untouched);
}

/* ---- a rename is independent of whether anything was linked offline ---- */
async function renamesApplyWithNoPendingLinks() {
    const store = newStore();
    await store.savePersonMetadataFields('P-1', { last_name: 'Byron' }, baseAt());
    globalThis.prksSetPendingPersonNames(await store.listOperations());
    /* No relationship intents at all -- the ordinary case for a rename. The
     * Work-detail overlay used to return the Work untouched whenever its
     * pending-link map was empty, which skipped the name overlay entirely and
     * left every Work still crediting the OLD name. That surface has no other
     * source for a pending rename: the acknowledgement path invalidates those
     * rows rather than patching them, because they are keyed by Work. */
    globalThis.prksSetPendingWorkRoles([]);
    const work = { id: 'W-1', roles: [
        { person_id: 'P-1', role_type: 'Author', first_name: 'Ada', last_name: 'Lovelace' },
    ] };
    const effective = globalThis.prksEffectiveWorkDetailRoles(work);
    assert.equal(effective.roles[0].last_name, 'Byron');
    assert.equal(work.roles[0].last_name, 'Lovelace', 'and the cached Work is untouched');
}

/* ---- the observed base, and what makes one unknowable ---- */
async function observedBaseIsValueAndRevision() {
    const person = { id: 'P-1', about: 'Server biography', last_name: 'Lovelace',
        field_revisions: Object.assign(globalThis.prksNewPersonFieldRevisions(), { about: 7 }) };
    const base = globalThis.prksObservedPersonFields(person);
    assert.equal(base.about.value, 'Server biography');
    assert.equal(base.about.revision, 7, 'value and revision come from the same detail');
    assert.equal(base.last_name.value, 'Lovelace');
    assert.equal(base.last_name.revision, 0);
    assert.equal(base.birth_date.value, '', 'and an absent value is empty, not undefined');

    assert.equal(globalThis.prksObservedPersonFields({ id: 'P-1', about: 'x' }), null,
        'a detail without revisions is not a usable base');
    assert.equal(globalThis.prksObservedPersonFields(Object.assign({}, person,
        { field_revisions: { about: 7 } })), null, 'nor is one missing a field');
}

/* ---- the editor: acknowledged base, effective display, typed draft ---- */

/* What the caches hold. `acknowledgedPersonBase` reads them exactly the way
 * the application does -- through the ordinary read-through -- so a test can
 * drive the real helper instead of a second copy of its rules. */
let stubbedPerson = null;
function stubCaches(person, revisions) {
    const detail = person ? Object.assign({}, person, { field_revisions: Object.assign(
        globalThis.prksNewPersonFieldRevisions(), revisions || {}) }) : null;
    stubbedPerson = detail;
    globalThis.prksOfflineReadEntity = async function (kind, id) {
        if (kind === 'person') {
            return { value: detail && detail.id === id ? detail : null,
                source: detail ? 'cache' : 'unavailable', cachedAt: null };
        }
        return { value: null, source: 'unavailable', cachedAt: null };
    };
}

/* The editor, in the three steps the component takes: open from the EFFECTIVE
 * record, measure the typed draft against it, save against the ACKNOWLEDGED
 * base. Anything that collapses two of those three shows up here. */
async function editorSession(store, personId, acknowledged) {
    const ops = await store.listOperations();
    return globalThis.prksEffectivePersonFields(
        acknowledged || { id: personId }, ops);
}

/* Opens the editor: the form shows `record`, and the base is pinned now. */
async function openEditor(store, personId, record) {
    const shown = {};
    globalThis.PRKS_PERSON_METADATA_FIELDS.forEach(function (name) {
        shown[name] = String(record[name] == null ? '' : record[name]);
    });
    const read = await globalThis.prksPinPersonProfileEditBase(
        personId, shown, await store.listOperations(), record.portrait);
    return { personId, shown, pinned: read && read.pinned, awaiting: read ? read.awaiting : {} };
}

/* Saves what the opened editor changed, measured against its pinned base. */
async function saveOpened(store, editor, typed) {
    if (!editor.pinned) return null;
    const draft = {};
    globalThis.PRKS_PERSON_METADATA_FIELDS.forEach(function (name) {
        if (Object.prototype.hasOwnProperty.call(typed, name)) {
            draft[name] = String(typed[name] == null ? '' : typed[name]);
        }
    });
    editor.pinned = reconcile.settleEditBase(editor.pinned, editor.acks || [], editor.awaiting);
    const edits = reconcile.pinnedEdits(editor.shown, draft, editor.pinned);
    if (edits.unknown.length) {
        throw Object.assign(new Error('changed elsewhere'), { code: 'changed_elsewhere' });
    }
    if (Object.keys(edits.changes).length) {
        const written = await store.savePersonMetadataFields(editor.personId, edits.changes, edits.base);
        editor.pinned = reconcile.advanceEditBase(editor.pinned, edits.changes, written);
        editor.shown = Object.assign({}, editor.shown, edits.changes);
    }
    return edits.changes;
}

/* Open and save with nothing in between. */
async function saveEditor(store, personId, typed, shownRecord) {
    const record = shownRecord || await editorSession(store, personId, stubbedPerson || { id: personId });
    return saveOpened(store, await openEditor(store, personId, record), typed);
}

const fieldRows = async (store, personId, field) => (await store.listOperations())
    .filter(r => r.operation === 'SET_PERSON_METADATA_FIELD' &&
        r.entity_id === personId && (!field || r.payload.field === field));

async function theEditorSavesOnlyWhatItChanged() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace',
        about: 'Server biography' };
    stubCaches(cached, { about: 3 });

    let shown = await editorSession(store, 'P-1', cached);
    assert.equal(shown.about, 'Server biography', 'nothing pending yet');
    let changed = await saveEditor(store, 'P-1',
        Object.assign({}, shown, { about: 'Pending biography' }));
    assert.deepEqual(Object.keys(changed), ['about'], 'one field was typed in, one is saved');
    const [about] = await fieldRows(store, 'P-1', 'about');
    assert.equal(about.base_revision, 3, 'measured against the acknowledged revision');

    /* Reopened: the form now shows the PENDING value. Saving without touching
     * anything must produce nothing -- the alternative is an editor that
     * rewrites every field's intent each time it is opened and closed. */
    shown = await editorSession(store, 'P-1', cached);
    assert.equal(shown.about, 'Pending biography');
    changed = await saveEditor(store, 'P-1', shown);
    assert.deepEqual(changed, {}, 'an untouched form changes nothing');
    const unchanged = await fieldRows(store, 'P-1', 'about');
    assert.equal(unchanged.length, 1);
    assert.equal(unchanged[0].op_id, about.op_id, 'and the intent is the same one');

    // A second field composes; the first is left exactly as it was.
    changed = await saveEditor(store, 'P-1', Object.assign({}, shown, { last_name: 'Byron' }));
    assert.deepEqual(Object.keys(changed), ['last_name']);
    assert.equal((await fieldRows(store, 'P-1')).length, 2);
    assert.equal((await fieldRows(store, 'P-1', 'about'))[0].op_id, about.op_id);
}

async function revertingAFieldRemovesTheIntent() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace',
        about: 'Server biography' };
    stubCaches(cached, { about: 3 });
    await saveEditor(store, 'P-1', { about: 'Pending biography' });
    assert.equal((await fieldRows(store, 'P-1', 'about')).length, 1);

    /* Reopened from the effective record and typed BACK to what the server
     * holds. A -> B -> A is not two changes, it is none: the operation has to
     * disappear, not become a request to write a value that is already there.
     *
     * This is the case a base taken from the on-screen record cannot get
     * right. That record already says "Pending biography", so the revert would
     * look like a change away from it and leave an intent behind. */
    const shown = await editorSession(store, 'P-1', cached);
    const changed = await saveEditor(store, 'P-1',
        Object.assign({}, shown, { about: 'Server biography' }));
    assert.deepEqual(Object.keys(changed), ['about'], 'the user did type something');
    assert.equal((await fieldRows(store, 'P-1', 'about')).length, 0,
        'and it left no intent behind');
    const after = await editorSession(store, 'P-1', cached);
    assert.equal(after.about, 'Server biography', 'the effective profile is the server\'s again');
}

async function oneBusyFieldNeverRefusesTheForm() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace',
        about: 'Server biography' };
    stubCaches(cached, { about: 3 });
    await saveEditor(store, 'P-1', { about: 'Pending biography' });
    const [about] = await fieldRows(store, 'P-1', 'about');
    await store.updateOperationSyncState(about.op_id, { status: 'syncing' });

    /* The biography is on the wire and cannot be rewritten. Every OTHER field
     * stays editable -- which only holds because the save carries what changed
     * rather than the whole form. */
    let shown = await editorSession(store, 'P-1', cached);
    let changed = await saveEditor(store, 'P-1',
        Object.assign({}, shown, { birth_date: '1815-12-10' }));
    assert.deepEqual(Object.keys(changed), ['birth_date']);
    assert.equal((await fieldRows(store, 'P-1', 'about'))[0].status, 'syncing',
        'and the biography is untouched');

    // The same holds once it has come back as a conflict the user must decide.
    await store.updateOperationSyncState(about.op_id,
        { status: 'conflict', server_result: { code: 'REVISION_CONFLICT' } });
    shown = await editorSession(store, 'P-1', cached);
    changed = await saveEditor(store, 'P-1',
        Object.assign({}, shown, { last_name: 'Byron' }));
    assert.deepEqual(Object.keys(changed), ['last_name']);
    assert.equal((await fieldRows(store, 'P-1', 'about'))[0].status, 'conflict');

    /* Editing the conflicted field ITSELF is the one thing that must refuse:
     * the user has an undecided conflict on exactly that value. */
    await assert.rejects(
        () => saveEditor(store, 'P-1',
            Object.assign({}, shown, { about: 'A third biography' })),
        e => e.prksLocalStoreCode === 'scope_busy');
}

async function aPendingCreationIsTheBaseForItsOwnEdits() {
    const store = newStore();
    stubCaches(null, null);
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });
    const personId = created.entity_id;
    const ops = await store.listOperations();
    const base = await globalThis.prksAcknowledgedPersonBase(personId, ops);
    assert.equal(base.last_name.value, 'Doe', 'the construction payload IS the base');
    assert.equal(base.last_name.revision, 0, 'at revision 0 -- known, not assumed');

    const shown = globalThis.prksPendingPersonDetail(created);
    const revisions = globalThis.prksPersonFieldRevisions(shown);
    assert.ok(revisions, 'a pending detail carries the revisions a Person detail needs');
    assert.ok(Object.values(revisions).every(r => r === 0), 'all at revision 0');
    assert.deepEqual(await saveEditor(store, personId, shown, shown), {},
        'the creation form and the editor agree, so reopening changes nothing');

    const changed = await saveEditor(store, personId,
        Object.assign({}, shown, { last_name: 'Byron' }), shown);
    assert.deepEqual(Object.keys(changed), ['last_name']);
    const [edit] = await fieldRows(store, personId, 'last_name');
    assert.deepEqual(edit.depends_on, [created.op_id],
        'still a separate decision, ordered behind the creation');
    assert.equal(
        (await store.listOperations()).find(r => r.op_id === created.op_id).payload.last_name,
        'Doe', 'and never folded into it');

    // And reverting it cancels, against the construction base like any other.
    const back = await editorSession(store, personId, shown);
    assert.equal(back.last_name, 'Byron');
    await saveEditor(store, personId, Object.assign({}, back, { last_name: 'Doe' }), back);
    assert.equal((await fieldRows(store, personId, 'last_name')).length, 0);
}

/* ---- a later Save never measures an older draft against a newer base (#689) ---- */
async function aLaterSaveKeepsTheBaseItOpenedOn() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(cached, { about: 3 });
    const tabA = await openEditor(store, 'P-1', cached);
    const tabB = await openEditor(store, 'P-1', cached);
    await saveOpened(store, tabA, { about: 'Text from A' });
    const [fromA] = await fieldRows(store, 'P-1', 'about');
    await store.updateOperationSyncState(fromA.op_id,
        { status: 'acknowledged', server_revision: 4 });
    stubCaches(Object.assign({}, cached, { about: 'Text from A' }), { about: 4 });

    await saveOpened(store, tabB, { about: 'Text from B' });
    const fromB = (await fieldRows(store, 'P-1', 'about')).find(r => r.status !== 'acknowledged');
    assert.equal(fromB.base_revision, 3,
        'B is measured against the revision it opened on, so the server refuses it as a conflict');
}

/* #1640: another device saved `about` at revision 4. This device's cached
 * detail still holds the value at revision 3. The pin pairs the old value
 * with ITS revision, so the save is refused as a conflict, never accepted
 * over the other device's text. */
async function aStaleDetailPinsItsOwnRevision() {
    const store = newStore();
    const stale = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Old' };
    stubCaches(stale, { about: 3 });
    const editor = await openEditor(store, 'P-1', stale);
    assert.deepEqual(editor.pinned.about, { value: 'Old', revision: 3 });
    await saveOpened(store, editor, { about: 'Mine' });
    const [row] = await fieldRows(store, 'P-1', 'about');
    assert.equal(row.base_revision, 3, 'the save is measured at the stale value\'s revision');

    stubCaches(stale, null);
    stubbedPerson.field_revisions = undefined;
    const unknown = await openEditor(newStore(), 'P-1', stale);
    assert.equal(unknown.pinned, null, 'a detail without revisions pins nothing');
}

/* The editor stays open after a partial save (a group change failed). Its
 * next Save replaces its own queued edit, or builds on it once acknowledged. */
async function anOpenEditorReplacesItsOwnEarlierSave() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(cached, { about: 3 });
    const editor = await openEditor(store, 'P-1', cached);
    await saveOpened(store, editor, { about: 'First' });
    await saveOpened(store, editor, { about: 'Second' });
    let rows = await fieldRows(store, 'P-1', 'about');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Second', 3]],
        'the session replaces its own unsent edit');

    await store.updateOperationSyncState(rows[0].op_id, { status: 'acknowledged', server_revision: 4 });
    await saveOpened(store, editor, { about: 'Third' });
    rows = (await fieldRows(store, 'P-1', 'about')).filter(r => r.status !== 'acknowledged');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Third', 4]],
        'after its acknowledgement the next edit is measured from it');

    await saveOpened(store, editor, { about: 'Server' });
    rows = (await fieldRows(store, 'P-1', 'about')).filter(r => r.status !== 'acknowledged');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Server', 4]],
        'returning to the opened value is a real change once an edit reached the server');
}

/* The runtime retires an acknowledged row as soon as it is emitted. */
async function anEditorKeepsItsAcknowledgementAfterTheRowRetires() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(cached, { about: 3 });
    const editor = await openEditor(store, 'P-1', cached);
    await saveOpened(store, editor, { about: 'First' });
    const [row] = await fieldRows(store, 'P-1', 'about');
    await store.updateOperationSyncState(row.op_id, { status: 'acknowledged', server_revision: 4 });
    const event = { relayed: { acknowledged: { server_revision: 4 }, operation: row.operation, op: row } };
    editor.acks = [reconcile.fieldAckOf(event, 'SET_PERSON_METADATA_FIELD'),
        reconcile.fieldAckOf({ acknowledged: { server_revision: 9 }, op: Object.assign({}, row, { op_id: 'other' }) },
            'SET_PERSON_METADATA_FIELD')];
    await store.deleteAcknowledgedOperation(row.op_id);
    await saveOpened(store, editor, { about: 'Second' });
    const rows = await fieldRows(store, 'P-1', 'about');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Second', 4]],
        'the next edit is measured from the retired acknowledgement, not from any other');
}

/* The ACK and the row's retirement land after the editor settled its pin,
 * so only the store's own read can see them. */
async function aRetirementAfterSettlementStillMeasuresFromItsAck() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(cached, { about: 3 });
    const editor = await openEditor(store, 'P-1', cached);
    await saveOpened(store, editor, { about: 'First' });
    const [row] = await fieldRows(store, 'P-1', 'about');
    editor.acks = [];
    await store.updateOperationSyncState(row.op_id, { status: 'acknowledged', server_revision: 4 });
    await store.deleteAcknowledgedOperation(row.op_id);
    await saveOpened(store, editor, { about: 'Second' });
    const rows = await fieldRows(store, 'P-1', 'about');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Second', 4]],
        'the store reads the retired acknowledgement in the same transaction as the write');

    const [second] = await fieldRows(store, 'P-1', 'about');
    await store.updateOperationSyncState(second.op_id, { status: 'acknowledged', server_revision: 5 });
    await store.deleteAcknowledgedOperation(second.op_id);
    await saveOpened(store, editor, { about: 'Third' });
    const [third] = await fieldRows(store, 'P-1', 'about');
    assert.equal(third.base_revision, 5, 'a later retired edit of the same editor is read the same way');
}

/* The server stores aliases in its own spelling. The ACK lands while the
 * editor reads its base, so both reads hold the new spelling at revision 4. */
async function anAliasAckDuringThePinSettlesTheField() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', aliases: '' };
    stubCaches(cached, { aliases: 3 });
    await saveEditor(store, 'P-1', { aliases: 'Alpha,Beta' }, cached);
    const [row] = await fieldRows(store, 'P-1', 'aliases');
    const shownRecord = Object.assign({}, cached, { aliases: 'Alpha,Beta' });
    stubCaches(Object.assign({}, cached, { aliases: 'Alpha, Beta' }), { aliases: 4 });

    const unsettled = await openEditor(store, 'P-1', shownRecord);
    await assert.rejects(() => saveOpened(store, unsettled, { aliases: 'Alpha,Beta,Gamma' }),
        e => e.code === 'changed_elsewhere', 'without its ACK the field stays unknown');

    const editor = await openEditor(store, 'P-1', shownRecord);
    await store.updateOperationSyncState(row.op_id, { status: 'acknowledged', server_revision: 4 });
    await store.deleteAcknowledgedOperation(row.op_id);
    editor.acks = [{ op_id: row.op_id, entity_id: 'P-1', server_revision: 4, value: 'Alpha,Beta' }];
    await saveOpened(store, editor, { aliases: 'Alpha,Beta,Gamma' });
    const rows = await fieldRows(store, 'P-1', 'aliases');
    assert.deepEqual(rows.map(r => [r.payload.value, r.base_revision]), [['Alpha,Beta,Gamma', 4]],
        'the ACK of the edit the form showed settles the field at its revision');

    const [queued] = await fieldRows(store, 'P-1', 'aliases');
    const stale = await openEditor(store, 'P-1', shownRecord);
    assert.deepEqual(stale.awaiting, {}, 'an unsent edit the form does not show is never awaited');
    const ack = { op_id: queued.op_id, entity_id: 'P-1', server_revision: 5, value: 'Alpha,Beta,Gamma' };
    assert.equal(reconcile.settleEditBase(stale.pinned, [ack], stale.awaiting), stale.pinned);
}

/* The session ends during the retired-ACK read of a revert. The delete of
 * the shown edit must not commit. */
async function aRevertThatLosesItsSessionKeepsTheQueuedEdit() {
    const store = newStore();
    const base = baseAt({ about: 3 }, { about: 'A' });
    await store.savePersonMetadataFields('P-1', { about: 'B' }, base);
    const shown = await ownedBase(store, 'P-1', base);
    let checks = 0;
    await assert.rejects(() => store.savePersonMetadataFields('P-1', { about: 'A' }, shown, () => ++checks < 4),
        e => e.prksLocalStoreCode === 'ownership_lost');
    assert.deepEqual((await fieldRows(store, 'P-1', 'about')).map(r => r.payload.value), ['B']);
}

async function anotherTabsUnsentEditIsNeverReplaced() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(cached, { about: 3 });
    const tabA = await openEditor(store, 'P-1', cached);
    const tabB = await openEditor(store, 'P-1', cached);
    await saveOpened(store, tabA, { about: 'Text from A' });
    await assert.rejects(() => saveOpened(store, tabB, { about: 'Text from B' }),
        e => e.prksLocalStoreCode === 'pending_elsewhere');
    let rows = await fieldRows(store, 'P-1', 'about');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.value, 'Text from A', 'A\'s unsent edit is kept');

    // Reopened, B sees A's text, and replacing it is now a deliberate choice.
    const reopened = await openEditor(store, 'P-1', await editorSession(store, 'P-1', cached));
    assert.equal(reopened.shown.about, 'Text from A');
    await saveOpened(store, reopened, { about: 'Text from B' });
    rows = await fieldRows(store, 'P-1', 'about');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.value, 'Text from B');
    assert.equal(rows[0].base_revision, 3);
}

async function aFieldChangedBeforeThePinIsUnknown() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', about: 'Server' };
    stubCaches(Object.assign({}, cached, { about: 'Newer' }), { about: 4 });
    // The form shows text older than the base the pin reads.
    const editor = await openEditor(store, 'P-1', cached);
    await assert.rejects(() => saveOpened(store, editor, { about: 'Mine' }),
        e => e.code === 'changed_elsewhere');
    assert.equal((await fieldRows(store, 'P-1', 'about')).length, 0);
    assert.deepEqual(await saveOpened(store, editor, { last_name: 'Byron' }), { last_name: 'Byron' },
        'an untouched field elsewhere does not block the rest of the form');
}

/* ---- an unknown field never reaches the queue ---- */
/* PRKS fetches the copy of an image URL when a page first shows it: that is no edit. */
async function onlyAnUploadedPortraitCountsAsAnotherPicture() {
    const store = newStore();
    const cached = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', image_url: 'https://example.com/a.png' };
    stubCaches(Object.assign({}, cached, { portrait: 'a1' }), { image_url: 4 });
    assert.equal((await openEditor(store, 'P-1', cached)).pinned.image_url.revision, 4);
    const uploaded = { id: 'P-1', first_name: 'Ada', last_name: 'Lovelace', image_url: '', portrait: 'a1' };
    stubCaches(Object.assign({}, uploaded, { portrait: 'b2' }), { image_url: 4 });
    assert.equal((await openEditor(store, 'P-1', uploaded)).pinned.image_url, null);
}

async function onlyProfileFieldsAreWritable() {
    const store = newStore();
    for (const field of ['id', 'created_at', 'groups', '']) {
        await assert.rejects(
            () => store.savePersonMetadataFields('P-1', { [field]: 'x' }, baseAt()),
            e => e.prksLocalStoreCode === 'unknown_field', field);
    }
}

async function anOlderSessionCannotCommitAFieldDuringTheRead() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const base = baseAt();
    const seeded = await store.savePersonMetadataFields('P-1', { about: 'Kept' }, base);
    assert.equal(seeded.length, 1);
    const owned = await ownedBase(store, 'P-1', base);
    const before = operationFingerprint(await store.listOperations());
    const session = { owned: true };
    loseOwnershipOnNextOperationsRead(idb, session);
    const written = await globalThis.prksSavePersonFieldsDurably(
        'P-1', { about: 'Stolen' }, owned, () => session.owned);
    assert.deepEqual(written, []);
    assert.equal(session.owned, false, 'ownership changed during the awaited read');
    assert.equal(operationFingerprint(await store.listOperations()), before,
        'the older session did not delete or replace the field operation');

    const live = await globalThis.prksSavePersonFieldsDurably(
        'P-1', { about: 'Stolen' }, owned, () => true);
    assert.equal(live.length, 1);
    assert.equal(live[0].payload.value, 'Stolen', 'a session that still owns the edit still writes');
    await settle();
    const omitted = await store.savePersonMetadataFields(
        'P-1', { birth_date: '1815-12-10' }, base);
    assert.equal(omitted.length, 1, 'no predicate keeps the existing write');

    const freshIdb = createFakeIndexedDBFactory();
    const fresh = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: freshIdb, uuid });
    runtimeForStore(fresh);
    await fresh.listOperations();
    const insertSession = { owned: true };
    loseOwnershipOnNextOperationsRead(freshIdb, insertSession);
    const inserted = await globalThis.prksSavePersonFieldsDurably(
        'P-2', { about: 'New' }, base, () => insertSession.owned);
    assert.deepEqual(inserted, []);
    assert.equal((await fresh.listOperations()).length, 0,
        'the older session did not insert a field operation');
}

async function anOlderSessionCannotCommitAHalfAppliedFieldReplacement() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    runtimeForStore(store);
    const base = baseAt();
    const seeded = await store.savePersonMetadataFields('P-1', { about: 'Old' }, base);
    assert.equal(seeded[0].payload.value, 'Old');
    const owned = await ownedBase(store, 'P-1', base);
    const before = operationFingerprint(await store.listOperations());
    const duringDelete = { owned: true };
    loseOwnershipOnNextOperationsDelete(idb, duringDelete);
    const deleted = await globalThis.prksSavePersonFieldsDurably(
        'P-1', { about: 'New' }, owned, () => duringDelete.owned);
    assert.deepEqual(deleted, []);
    assert.equal(duringDelete.owned, false, 'ownership changed during the delete');
    const afterDelete = await store.listOperations();
    assert.equal(operationFingerprint(afterDelete), before,
        'aborting during the delete leaves the queued field');
    assert.equal(afterDelete.some(r => r.payload && r.payload.value === 'New'), false);
    assert.equal(afterDelete.some(r => r.payload && r.payload.value === 'Old'), true);

    const duringInsert = { owned: true };
    loseOwnershipOnNextOperationsPut(idb, duringInsert);
    const inserted = await globalThis.prksSavePersonFieldsDurably(
        'P-1', { about: 'New' }, owned, () => duringInsert.owned);
    assert.deepEqual(inserted, []);
    assert.equal(duringInsert.owned, false, 'ownership changed during the insert');
    const afterInsert = await store.listOperations();
    assert.equal(operationFingerprint(afterInsert), before,
        'aborting during the insert leaves the queued field');
    assert.equal(afterInsert.some(r => r.payload && r.payload.value === 'New'), false);
}

async function aCommittedFieldWriteStillNotifiesAfterTheEditorMovesOn() {
    const idb = createFakeIndexedDBFactory();
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: idb, uuid });
    const runtime = runtimeForStore(store);
    await store.listOperations();
    const session = { owned: true };
    loseOwnershipWhenWriteCommits(idb, session);
    const written = await globalThis.prksSavePersonFieldsDurably(
        'P-1', { about: 'New' }, baseAt(), () => session.owned);
    assert.equal(session.owned, false, 'ownership ended as the commit was delivered');
    assert.equal(written.length, 1);
    assert.equal(written[0].payload.value, 'New');
    assert.equal((await store.listOperations()).some(r => r.payload && r.payload.value === 'New'), true);
    assert.ok(runtime.notifications() >= 1, 'a committed field still notifies sync');
}

function personDetailUsesGuardedOfflineRead() {
    // The Person detail route opts in without changing People list warming,
    // durable creates/deletes or cache-provenance media suppression.
    const fs = require('node:fs');
    const path = require('node:path');
    const app = fs.readFileSync(path.join(__dirname, '../../frontend/js/app.js'), 'utf8');
    const begin = app.indexOf("case 'person': {");
    const end = app.indexOf('default: {', begin);
    assert(begin > 0 && end > begin, 'Person detail route is present');
    const segment = app.slice(begin, end);
    assert.match(segment, /prksOfflineDetailFetch\(/);
    assert.match(segment, /domain:\s*PRKS_PEOPLE_DOMAIN/);
    assert.match(segment, /preferCacheWhenOffline:\s*true/);
    assert.match(segment, /prksIsPersonKeyValue\(value, personId\)/);
    assert.match(segment, /prksPendingPersonDeletions/);
    assert.match(segment, /prksPendingPersonCreates/);
    assert.match(segment, /prksResolveOfflinePerson\(/);
    assert.match(segment, /prksEffectivePersonRecord\(/);
    assert.match(segment, /personOfflineCached\s*=\s*offlinePerson\.source\s*===\s*'cache'/,
        'a cached Person must still suppress offline portrait/thumbnail fetches');
    const people = app.indexOf("case 'people': {");
    const role = app.indexOf("case 'people-role': {", people);
    assert(people > 0 && role > people);
    assert.doesNotMatch(app.slice(people, role), /preferCacheWhenOffline:\s*true/,
        'People index remains server-first and warms the offline catalogue');
}

/* The page patches its copy with the text it sent. Without `value_omitted`
 * the answer may hold other text, so it is not an acknowledgement of this one. */
function anAcknowledgementSaysItLeftTheValueOut() {
    const op = { entity_id: 'P-1', payload: { field: 'about', value: 'x' } };
    const answer = { code: 'ACKNOWLEDGED', person_id: 'P-1', field: 'about', changed: true,
        server_revision: 4, value_omitted: true };
    const { isResult } = globalThis.prksPersonMetadataSyncHandler;
    assert.equal(isResult(answer, op), true);
    assert.equal(isResult(Object.assign({}, answer, { value_omitted: false }), op), false);
}

async function main() {
    anAcknowledgementSaysItLeftTheValueOut();
    personDetailUsesGuardedOfflineRead();
    await fieldsAreIndependent();
    await repeatedEditsCoalesce();
    await editsFollowCreation();
    await aRefusedCreationBlocksItsEdits();
    await effectiveProfileComposes();
    await pendingRenamesReachCreditRows();
    await renamesApplyWithNoPendingLinks();
    await observedBaseIsValueAndRevision();
    await onlyProfileFieldsAreWritable();
    await theEditorSavesOnlyWhatItChanged();
    await revertingAFieldRemovesTheIntent();
    await oneBusyFieldNeverRefusesTheForm();
    await aPendingCreationIsTheBaseForItsOwnEdits();
    await aLaterSaveKeepsTheBaseItOpenedOn();
    await aStaleDetailPinsItsOwnRevision();
    await anOpenEditorReplacesItsOwnEarlierSave();
    await anEditorKeepsItsAcknowledgementAfterTheRowRetires();
    await aRetirementAfterSettlementStillMeasuresFromItsAck();
    await anAliasAckDuringThePinSettlesTheField();
    await aRevertThatLosesItsSessionKeepsTheQueuedEdit();
    await anotherTabsUnsentEditIsNeverReplaced();
    await aFieldChangedBeforeThePinIsUnknown();
    await onlyAnUploadedPortraitCountsAsAnotherPicture();
    await anOlderSessionCannotCommitAFieldDuringTheRead();
    await anOlderSessionCannotCommitAHalfAppliedFieldReplacement();
    await aCommittedFieldWriteStillNotifiesAfterTheEditorMovesOn();
    console.log('All ' + checks + ' person profile checks passed');
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
