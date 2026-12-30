"use strict";
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { withFailingReads } = require('./lib/cache_faults.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
const readOrder = require('./lib/read_order.js');
readOrder.install();
/* An operation created after every cached read so far. */
const opNow = () => readOrder.operation();
require('../../frontend/js/name-order.js');
require('../../frontend/js/work-role-state.js');
require('../../frontend/js/work-metadata-state.js');
require('../../frontend/js/person-metadata-state.js');
/* The REAL credit helper: the shipped `PrksWorkCard` module, loaded through
 * Node's TypeScript stripping rather than the precedence rule being restated
 * here -- a test that reimplemented the rule could not catch the overlay
 * feeding it the wrong input. */
globalThis.window = globalThis;
require('./lib/app_modules.js');
const { workCardCreditText: creditLine } = require('../../frontend-app/src/components/work-card.ts');
strict.equal(typeof creditLine, 'function', 'the shipped credit helper must be loadable');

let sequence = 0;
const uuid = () => '00000000-0000-4000-8000-' + (++sequence).toString(16).padStart(12, '0');

const JANE = 'P-JANE', ED = 'P-ED';
const link = (person, role, canonical, credit) => ({
    person_id: person, role_type: role, order_index: 0,
    canonical_name: canonical, credit_name: credit || '',
    display_name: credit || canonical,
});
const op = (workId, operation, person, role, credit, extra) => Object.assign({
    operation, entity_type: 'work', entity_id: workId, status: 'pending',
    payload: Object.assign({ person_id: person, role_type: role },
        operation === 'REMOVE_WORK_PERSON_ROLE' ? {} : { credit_name: credit || '' }),
    local_context: { person: { canonical_name: person === JANE ? 'Jane Doe' : 'Ed Smith' } },
}, extra || {});

/* ---- the effective relationship overlay ---- */
function overlay() {
    const work = {
        id: 'W-1', author_text: 'Text Author',
        linked_people: [link(JANE, 'Author', 'Jane Doe')],
        linked_authors: 'Jane Doe', primary_author: 'Jane Doe', primary_editor: '',
    };
    const frozen = JSON.stringify(work);

    // A pending REMOVE drops exactly that element.
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    let out = globalThis.prksEffectiveWorkRoles(work);
    assert.deepEqual(out.linked_people, []);
    assert.equal(out.linked_authors, '');
    assert.equal(out.primary_author, '');
    assert.equal(JSON.stringify(work), frozen, 'the acknowledged row is never mutated');

    // A pending ADD appends, the way the server appends.
    globalThis.prksSetPendingWorkRoles([op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Author')]);
    out = globalThis.prksEffectiveWorkRoles(work);
    assert.equal(out.linked_authors, 'Jane Doe, Ed Smith');
    assert.equal(out.primary_author, 'Jane Doe', 'an addition never reorders what is there');

    /* A pending credit edit replaces the override and the resolved name, and
     * leaves the canonical one -- so CLEARING it can still reveal the Person's
     * own name, which "Mark Twain" alone could never be turned back into. */
    globalThis.prksSetPendingWorkRoles(
        [op('W-1', 'SET_WORK_PERSON_ROLE_CREDIT', JANE, 'Author', 'J. D.')]);
    out = globalThis.prksEffectiveWorkRoles(work);
    assert.equal(out.linked_people[0].credit_name, 'J. D.');
    assert.equal(out.linked_people[0].display_name, 'J. D.');
    assert.equal(out.linked_people[0].canonical_name, 'Jane Doe');
    assert.equal(out.linked_authors, 'J. D.');

    globalThis.prksSetPendingWorkRoles(
        [op('W-1', 'SET_WORK_PERSON_ROLE_CREDIT', JANE, 'Author', '')]);
    out = globalThis.prksEffectiveWorkRoles(work);
    assert.equal(out.linked_authors, 'Jane Doe', 'clearing reveals the canonical name');

    // A row that does not carry the structured links is returned untouched:
    // inventing columns there would fail its own shape validator.
    globalThis.prksSetPendingWorkRoles([op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Author')]);
    const flat = { id: 'W-1', linked_authors: 'Jane Doe' };
    assert.equal(globalThis.prksEffectiveWorkRoles(flat), flat);

    // Other Works are untouched.
    const other = { id: 'W-2', linked_people: [], linked_authors: '' };
    assert.equal(globalThis.prksEffectiveWorkRoles(other), other);
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- credit composition, through the REAL helper ---- */
function composition() {
    const credit = w => creditLine(globalThis.prksEffectiveWorkMetadata(
        globalThis.prksEffectiveWorkRoles(w), []));
    const base = extra => Object.assign({
        id: 'W-1', linked_people: [], linked_authors: '', primary_author: '',
        primary_editor: '', author_text: '',
    }, extra);

    /* The precedence rule stays where it already lives. These assert the
     * COMPOSITION, not a restatement of the algorithm: the overlay feeds the
     * shipped credit helper and the helper decides. */
    globalThis.prksSetPendingWorkRoles([op('W-1', 'ADD_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.equal(credit(base({ author_text: 'Text Author' })), 'Author: Jane Doe',
        'a pending Author outranks author_text at once');

    const linked = base({
        author_text: 'Text Author', linked_people: [link(JANE, 'Author', 'Jane Doe')],
        linked_authors: 'Jane Doe', primary_author: 'Jane Doe',
    });
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.equal(credit(linked), 'Author: Text Author',
        'removing the last Author reveals author_text');

    const withEditor = base({
        linked_people: [link(JANE, 'Author', 'Jane Doe'), link(ED, 'Editor', 'Ed Smith')],
        linked_authors: 'Jane Doe', primary_author: 'Jane Doe', primary_editor: 'Ed Smith',
    });
    assert.equal(credit(withEditor), 'Editor: Ed Smith',
        'with author_text empty, the Editor is the fallback');

    globalThis.prksSetPendingWorkRoles([]);
    assert.equal(credit(base({ author_text: 'Text Author', primary_editor: 'Ed Smith',
        linked_people: [link(ED, 'Editor', 'Ed Smith')] })), 'Author: Text Author',
        'author_text still outranks a linked Editor');
}

/* ---- pending roles and pending author_text compose ---- */
function crossFamily() {
    const work = {
        id: 'W-1', author_text: 'Old',
        linked_people: [link(JANE, 'Author', 'Jane Doe')],
        linked_authors: 'Jane Doe', primary_author: 'Jane Doe', primary_editor: '',
    };
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    const metadataOps = [{
        operation: 'SET_WORK_METADATA_FIELD', entity_type: 'work', entity_id: 'W-1',
        status: 'pending', payload: { field: 'author_text', value: 'New' },
    }];
    /* Two families, one displayed credit. Composition has to use the effective
     * state of BOTH -- the relationship overlay decides there is no linked
     * Author left, and the metadata overlay decides what author_text now is. */
    const effective = globalThis.prksEffectiveWorkMetadata(
        globalThis.prksEffectiveWorkRoles(work), metadataOps);
    assert.equal(creditLine(effective), 'Author: New');
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- the Person direction ---- */
function personMembership() {
    const work = { id: 'W-1', linked_people: [link(JANE, 'Author', 'Jane Doe')] };
    globalThis.prksSetPendingWorkRoles([op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Editor')]);
    assert.deepEqual(globalThis.prksEffectivePersonRoles(work, ED), ['Editor'],
        'a pending link makes the Work appear under that Person');
    assert.deepEqual(globalThis.prksEffectivePersonRoles(work, JANE), ['Author']);
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.deepEqual(globalThis.prksEffectivePersonRoles(work, JANE), [],
        'and a pending unlink hides it');
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- the Work DETAIL panel's own shape ---- */
function detailRoles() {
    const work = { id: 'W-1', roles: [
        { id: 'P-JANE', role_type: 'Author', order_index: 0, credit_name: '',
          first_name: 'Jane', last_name: 'Doe' },
    ] };
    const frozen = JSON.stringify(work);
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.deepEqual(globalThis.prksEffectiveWorkDetailRoles(work).roles, []);
    assert.equal(JSON.stringify(work), frozen, 'the acknowledged entity is never mutated');

    /* A pending ADD renders from the Person row captured WITH the intent --
     * the detail panel draws profile links and alias tooltips from it, and a
     * Person cache may simply not be present. */
    const withPerson = op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Editor');
    withPerson.local_context = { person: { id: ED, first_name: 'Ed', last_name: 'Smith',
        canonical_name: 'Ed Smith' } };
    globalThis.prksSetPendingWorkRoles([withPerson]);
    const out = globalThis.prksEffectiveWorkDetailRoles(work).roles;
    assert.equal(out.length, 2);
    assert.equal(out[1].id, ED);
    assert.equal(out[1].role_type, 'Editor');
    assert.equal(out[1].last_name, 'Smith');

    // Without that context the optimistic row is withheld rather than blank.
    const contextless = op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Editor');
    contextless.local_context = null;
    globalThis.prksSetPendingWorkRoles([contextless]);
    assert.equal(globalThis.prksEffectiveWorkDetailRoles(work).roles.length, 1);
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- the Person's own page ---- */
function personPage() {
    const person = { id: JANE, works: [{ id: 'W-1', title: 'Old paper' }] };
    const summary = { id: 'W-2', title: 'New paper' };

    // A pending link makes the Work appear on that Person's page at once.
    const adding = op('W-2', 'ADD_WORK_PERSON_ROLE', JANE, 'Author');
    adding.local_context = { person: { canonical_name: 'Jane Doe' }, work: summary };
    globalThis.prksSetPendingWorkRoles([adding]);
    let works = globalThis.prksEffectivePersonWorks(person, person.works);
    assert.deepEqual(works.map(w => w.id), ['W-1', 'W-2']);

    // Without a captured summary it is not invented.
    const bare = op('W-2', 'ADD_WORK_PERSON_ROLE', JANE, 'Author');
    bare.local_context = { person: { canonical_name: 'Jane Doe' } };
    globalThis.prksSetPendingWorkRoles([bare]);
    assert.deepEqual(globalThis.prksEffectivePersonWorks(person, person.works)
        .map(w => w.id), ['W-1']);

    // A pending unlink hides it.
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.deepEqual(globalThis.prksEffectivePersonWorks(person, person.works), []);

    /* ... but only when NO effective role of this Person remains on it.
     * Unlinking an Author from a file they also translated must not remove the
     * file from their page. */
    const alsoTranslator = op('W-1', 'ADD_WORK_PERSON_ROLE', JANE, 'Translator');
    alsoTranslator.local_context = { person: { canonical_name: 'Jane Doe' } };
    globalThis.prksSetPendingWorkRoles([
        op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author'), alsoTranslator]);
    assert.deepEqual(globalThis.prksEffectivePersonWorks(person, person.works)
        .map(w => w.id), ['W-1']);

    // Another Person's page is untouched.
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', JANE, 'Author')]);
    assert.deepEqual(globalThis.prksEffectivePersonWorks({ id: ED, works: person.works },
        person.works).map(w => w.id), ['W-1']);
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- the Research Graph ---- */
function graphOverlay() {
    const snapshot = () => ({
        meta: { people_included: true, node_count: 2, edge_count: 0 },
        nodes: [
            { id: 'work:W-1', record_id: 'W-1', type: 'work', label: 'Paper', route: '#/works/W-1' },
            { id: 'person:P-ED', record_id: 'P-ED', type: 'person', label: 'Ed Smith',
              route: '#/people/P-ED' },
        ],
        edges: [],
    });
    const withPerson = op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Author');
    withPerson.local_context = { person: { first_name: 'Ed', last_name: 'Smith' } };

    // A pending Author link draws its edge against the node already present.
    globalThis.prksSetPendingWorkRoles([withPerson]);
    let out = globalThis.prksEffectiveResearchGraphRoles(snapshot());
    assert.equal(out.edges.length, 1);
    assert.equal(out.edges[0].id, 'work_author:person:P-ED>work:W-1');
    assert.equal(out.edges[0].type, 'work_author');
    assert.equal(out.meta.edge_count, 1, 'meta counts stay honest');

    /* Only the AUTHOR role produces an edge: the people layer indexes that role
     * alone, so a pending Editor link drawing one would show a relationship the
     * Graph does not represent. */
    const editor = op('W-1', 'ADD_WORK_PERSON_ROLE', ED, 'Editor');
    editor.local_context = withPerson.local_context;
    globalThis.prksSetPendingWorkRoles([editor]);
    assert.equal(globalThis.prksEffectiveResearchGraphRoles(snapshot()).edges.length, 0);

    // A snapshot without the people layer is never touched.
    const core = snapshot(); core.meta.people_included = false;
    globalThis.prksSetPendingWorkRoles([withPerson]);
    assert.equal(globalThis.prksEffectiveResearchGraphRoles(core), core);

    /* A Person the snapshot does not hold is CONSTRUCTED from the captured
     * name parts -- the same node the server emits, not an approximation. */
    const jane = op('W-1', 'ADD_WORK_PERSON_ROLE', JANE, 'Author');
    jane.local_context = { person: { first_name: 'Jane', last_name: 'Doe' } };
    globalThis.prksSetPendingWorkRoles([jane]);
    out = globalThis.prksEffectiveResearchGraphRoles(snapshot());
    const node = out.nodes.find(n => n.id === 'person:P-JANE');
    assert.deepEqual(node, { id: 'person:P-JANE', record_id: 'P-JANE', type: 'person',
        label: 'Jane Doe', route: '#/people/P-JANE' });
    assert.equal(out.edges.length, 1);

    /* Without name parts there is nothing EXACT to draw. The intent is still
     * durable and still synchronizes; only its optimistic edge is withheld --
     * a placeholder label would be a visible lie that corrected itself on
     * acknowledgement. */
    const nameless = op('W-1', 'ADD_WORK_PERSON_ROLE', JANE, 'Author');
    nameless.local_context = null;
    globalThis.prksSetPendingWorkRoles([nameless]);
    out = globalThis.prksEffectiveResearchGraphRoles(snapshot());
    assert.equal(out.edges.length, 0);
    assert.equal(out.nodes.length, 2);

    // A Work the snapshot does not hold has no edge to draw either.
    const elsewhere = op('W-OTHER', 'ADD_WORK_PERSON_ROLE', ED, 'Author');
    elsewhere.local_context = withPerson.local_context;
    globalThis.prksSetPendingWorkRoles([elsewhere]);
    assert.equal(globalThis.prksEffectiveResearchGraphRoles(snapshot()).edges.length, 0);

    // A pending unlink hides an acknowledged edge.
    const linked = snapshot();
    linked.edges.push({ id: 'work_author:person:P-ED>work:W-1', type: 'work_author',
        source: 'person:P-ED', target: 'work:W-1' });
    globalThis.prksSetPendingWorkRoles([op('W-1', 'REMOVE_WORK_PERSON_ROLE', ED, 'Author')]);
    assert.equal(globalThis.prksEffectiveResearchGraphRoles(linked).edges.length, 0);
    globalThis.prksSetPendingWorkRoles([]);
}

/* ---- the acknowledgement patches the cached Graph ---- */
async function graphReconciliation() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const snapshot = {
        meta: { people_included: true, node_count: 2, edge_count: 0 },
        nodes: [
            { id: 'work:W-1', record_id: 'W-1', type: 'work', label: 'Paper', route: '#/works/W-1' },
            { id: 'person:P-ED', record_id: 'P-ED', type: 'person', label: 'Ed Smith',
              route: '#/people/P-ED' },
        ],
        edges: [],
    };
    await cache.putEntity('research-graph-people', 'snapshot',
        JSON.parse(JSON.stringify(snapshot)));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads'); } });

    assert.equal(await offline.reconcileWorkRole({ work_id: 'W-1', person_id: ED,
        role_type: 'Author', present: true, credit_name: '', server_revision: 1 }, opNow()), true);
    let edges = (await cache.getEntity('research-graph-people', 'snapshot')).value.edges;
    assert.equal(edges.length, 1);
    assert.equal(edges[0].id, 'work_author:person:P-ED>work:W-1');

    // ... and removing it takes the edge away again.
    assert.equal(await offline.reconcileWorkRole({ work_id: 'W-1', person_id: ED,
        role_type: 'Author', present: false, credit_name: '', server_revision: 2 }, opNow()), true);
    edges = (await cache.getEntity('research-graph-people', 'snapshot')).value.edges;
    assert.equal(edges.length, 0);

    /* An UNREADABLE Graph cache is not "nothing to patch". Retiring there
     * would leave the snapshot claiming a relationship the server no longer
     * has, with no operation left to correct it. */
    const unreadable = withFailingReads(cache, 'getEntity', ([kind]) => kind === 'research-graph-people');
    const blocked = createPrksOfflineRuntime({ store: unreadable, window: null,
        prksRequest: async () => { throw new Error('no reads'); } });
    assert.equal(await blocked.reconcileWorkRole({ work_id: 'W-1', person_id: ED,
        role_type: 'Author', present: true, credit_name: '', server_revision: 4 }, opNow()), false);

    /* A role that produces no edge leaves the snapshot alone entirely, and a
     * Person the snapshot does not hold cannot gain an exact node from an
     * acknowledgement -- so that is left for the next read. */
    for (const result of [
        { person_id: ED, role_type: 'Editor', present: true },
        { person_id: 'P-UNKNOWN', role_type: 'Author', present: true },
    ]) {
        assert.equal(await offline.reconcileWorkRole(Object.assign({ work_id: 'W-1',
            credit_name: '', server_revision: 3 }, result), opNow()), true);
        assert.equal((await cache.getEntity('research-graph-people', 'snapshot'))
            .value.edges.length, 0);
    }
}

/* ---- one active intent per element ---- */
async function coalescing() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const rows = async () => (await store.listOperations())
        .filter(r => globalThis.PRKS_WORK_ROLE_OPERATION_TYPES.indexOf(r.operation) !== -1);
    const save = (state, observed) => store.saveWorkPersonRole('W-1',
        { person_id: JANE, role_type: 'Author', state },
        { state: observed.state, revision: observed.revision },
        { person: { canonical_name: 'Jane Doe' } });

    /* Opposite cancel before send: absent -> ADD -> REMOVE is not two
     * changes; it is none. SPLIT with the thin Chromium scenario
     * test_linking_and_unlinking_before_it_sends_leaves_no_intent (role
     * modal / unlink confirm / reconnect silence); this store path owns the
     * empty-queue arithmetic for both opposite directions. */
    const absent = { state: null, revision: 0 };
    await save('', absent);
    assert.equal((await rows())[0].operation, 'ADD_WORK_PERSON_ROLE');
    assert.equal((await rows())[0].status, 'pending');
    await save(null, absent);
    assert.equal((await rows()).length, 0,
        'link then unlink before send leaves no intent to transmit');

    // Undo of an unlink brings the link back at its place; a credit edit keeps that place.
    await store.saveWorkPersonRole('W-1', { person_id: JANE, role_type: 'Author', order_index: 0, state: '' }, absent);
    await save('J. Doe', absent);
    assert.deepEqual((await rows()).map(row => row.payload),
        [{ person_id: JANE, role_type: 'Author', credit_name: 'J. Doe', order_index: 0 }]);
    await save(null, absent);

    // present -> REMOVE -> ADD likewise (opposite direction).
    const present = { state: '', revision: 3 };
    await save(null, present);
    assert.equal((await rows())[0].operation, 'REMOVE_WORK_PERSON_ROLE');
    assert.equal((await rows())[0].status, 'pending');
    await save('', present);
    assert.equal((await rows()).length, 0,
        'unlink then re-link to the acknowledged base leaves no intent');

    /* Changing one's mind about a credit twice is ONE operation naming the
     * last choice -- and it is a CREDIT operation, because the element was
     * already present. An ADD that silently edited an existing link would be
     * harder to reason about on replay. */
    const credited = { state: 'Mark Twain', revision: 5 };
    await save('Samuel Clemens', credited);
    await save('', credited);
    let list = await rows();
    assert.equal(list.length, 1);
    assert.equal(list[0].operation, 'SET_WORK_PERSON_ROLE_CREDIT');
    assert.equal(list[0].payload.credit_name, '');
    assert.equal(list[0].base_revision, 5, 'still measured against the acknowledged base');

    // The same desired state keeps the row rather than minting a second op_id.
    const before = list[0].op_id;
    await save('', credited);
    list = await rows();
    assert.equal(list.length, 1);
    assert.equal(list[0].op_id, before);

    // A POSSIBLY SENT row is immutable: it may already be ledgered.
    await store.claimOperation(before);
    await assert.rejects(() => save('Anything', credited),
        e => e.prksLocalStoreCode === 'scope_busy');
    assert.equal((await rows())[0].payload.credit_name, '');

    // Elements are independent: another role on the same Person is its own scope.
    await store.saveWorkPersonRole('W-1',
        { person_id: JANE, role_type: 'Translator', state: '' },
        { state: null, revision: 0 }, null);
    assert.equal((await rows()).length, 2);
}

/* ---- a link to a Person this device has not synchronized yet ---- */
async function creationDependency() {
    const store = createPrksLocalStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory(), uuid });
    const created = await store.createPerson({ first_name: 'Jane', last_name: 'Doe' });

    /* The role must WAIT for the creation. Without the dependency the
     * coordinator is free to send the link first, and the server refuses a
     * relationship to a Person it has never heard of -- so the user's link is
     * lost for a reason they cannot see or fix.
     *
     * This is the case the first implementation could never produce: the
     * prerequisite was searched for inside an array already filtered to the
     * three role operation types, so `depends_on` was silently always empty. */
    const role = await store.saveWorkPersonRole('W-1',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(role.depends_on, [created.op_id],
        'the link depends on the creation that gives its Person an identity');

    // A Person typed into the link form is created in the link's own transaction.
    const typed = { id: 'P-' + 'b'.repeat(32), first_name: 'Nora', last_name: 'Novel' };
    const linkTyped = roleType => store.saveWorkPersonRole('W-3',
        { person_id: typed.id, role_type: roleType, state: '' }, { state: null, revision: 0 }, null, typed);
    await assert.rejects(() => linkTyped(' '));
    const people = async () => (await store.listOperations()).filter(row => row.operation === 'CREATE_PERSON');
    assert.equal((await people()).length, 1, 'a refused link leaves no Person');
    const linked = await linkTyped('Author');
    const nora = (await people()).find(row => row.entity_id === typed.id);
    assert.deepEqual([nora.payload.first_name, nora.payload.last_name], ['Nora', 'Novel']);
    assert.deepEqual(linked.depends_on, [nora.op_id]);

    // A Person the server already knows needs no prerequisite at all.
    const existing = await store.saveWorkPersonRole('W-1',
        { person_id: 'P-' + 'a'.repeat(32), role_type: 'Editor', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(existing.depends_on, [],
        'an ordinary link carries no dependency to wait on');

    /* A refused undo leaves the queue as an accepted one does, so only a waiting one can be trusted. */
    const removal = afterIsUndo => store.saveWorkPersonRole('W-1',
        { person_id: 'P-' + '7'.repeat(32), role_type: 'Editor', state: null }, { state: '', revision: 3 },
        null, undefined, 'op-that-left', afterIsUndo);
    await assert.rejects(() => removal(true), error => error.prksLocalStoreCode === 'prior_unknown');
    assert.deepEqual((await removal(false)).depends_on, []);

    /* An ACKNOWLEDGED creation is no longer a prerequisite: the server holds
     * that Person, so a later link stands on its own. Keeping the dependency
     * would pin a retired row in the store forever. */
    await store.updateOperationSyncState(created.op_id, { status: 'acknowledged' });
    const later = await store.saveWorkPersonRole('W-2',
        { person_id: created.entity_id, role_type: 'Author', state: '' },
        { state: null, revision: 0 }, null);
    assert.deepEqual(later.depends_on, []);
}

/* ---- the handler's result contract ---- */
function handlerContract() {
    const handler = globalThis.prksWorkRoleSyncHandler;
    const operation = op('W-1', 'ADD_WORK_PERSON_ROLE', JANE, 'Author', 'Mark Twain');
    /* The acknowledgement states the Person's own name too: a cached Work
     * detail that does not yet hold this link cannot build its row without it,
     * and the alternative is a blank chip or discarding the whole cached Work. */
    const ack = { work_id: 'W-1', person_id: JANE, role_type: 'Author',
        code: 'ACKNOWLEDGED', changed: true, server_revision: 2,
        present: true, credit_name: 'Mark Twain',
        first_name: 'Jane', last_name: 'Doe' };
    assert.equal(handler.isResult(ack, operation), true);
    for (const wrong of [{ work_id: 'W-2' }, { person_id: 'P-X' }, { role_type: 'Editor' },
        { present: 'yes' }, { credit_name: null }, { server_revision: -1 },
        { first_name: null }, { last_name: 7 }]) {
        assert.equal(handler.isResult(Object.assign({}, ack, wrong), operation), false,
            JSON.stringify(wrong));
    }
    const conflict = { work_id: 'W-1', person_id: JANE, role_type: 'Author',
        code: 'REVISION_CONFLICT', current_revision: 4,
        current: { present: true, credit_name: 'Mark Twain' },
        requested: { present: false, credit_name: '' } };
    assert.equal(handler.isResult(conflict, operation), true);
    assert.equal(handler.isResult(Object.assign({}, conflict, { current: true }), operation), false,
        'presence alone was never the state');
    for (const code of ['ENTITY_NOT_FOUND', 'PERSON_NOT_FOUND']) {
        assert.equal(handler.isResult(
            { work_id: 'W-1', person_id: JANE, role_type: 'Author', code }, operation), true, code);
    }
    assert.equal(handler.isResult({ work_id: 'W-1', person_id: JANE,
        role_type: 'Author', code: 'SOMETHING' }, operation), false);
    assert.equal(handler.terminal(conflict).conflict.current_value, 'Mark Twain');
}

/* ---- acknowledgement reaches every cached representation ---- */
async function reconciliation() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const row = () => ({ id: 'W-1', title: 'Paper',
        linked_people: [link(JANE, 'Author', 'Jane Doe')],
        linked_authors: 'Jane Doe', primary_author: 'Jane Doe', primary_editor: '' });
    await cache.putEntity('work', 'W-1', row());
    await cache.putList('works-browse:index', [row(), { id: 'W-2', linked_people: [] }], '');
    await cache.putList('recent:index', [row()], '');
    await cache.putEntity('folder', 'F1', { id: 'F1', works: [row()] });
    await cache.putEntity('playlist', 'PL1', { id: 'PL1', items: [row()] });
    await cache.putEntity('work-people-state', 'W-1',
        { work_id: 'W-1', scopes: [{ person_id: JANE, role_type: 'Author',
            revision: 1, present: true }] });
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });

    assert.equal(await offline.reconcileWorkRole({ work_id: 'W-1', person_id: ED,
        role_type: 'Editor', present: true, credit_name: '', server_revision: 1,
        canonical_name: 'Ed Smith', first_name: 'Ed', last_name: 'Smith' }, opNow()), true);

    const coherent = r => {
        assert.equal(r.linked_people.length, 2);
        assert.equal(r.linked_people[1].last_name, 'Smith', 'a list can sort by the new author at once');
        assert.equal(r.primary_editor, 'Ed Smith');
        assert.equal(r.linked_authors, 'Jane Doe',
            'the flattened columns are DERIVED, so a row cannot disagree with itself');
    };
    coherent((await cache.getEntity('work', 'W-1')).value);
    coherent((await cache.getEntity('playlist', 'PL1')).value.items[0]);
    /* An Editor ACK also sweeps Folders and the browse lists. A copy the sweep
     * has not reached yet is patched. */
    const browse = await cache.getList('works-browse:index');
    const recent = await cache.getList('recent:index');
    const folder = await cache.getEntity('folder', 'F1');
    if (browse) coherent(browse.value.find(r => r.id === 'W-1'));
    if (recent) coherent(recent.value[0]);
    if (folder) coherent(folder.value.works[0]);
    if (browse) assert.equal(browse.value.find(r => r.id === 'W-2').linked_people.length, 0,
        'other Works are untouched');
    await offline._domainCleanup('works-browse');
    await offline._domainCleanup('folders');
    assert.equal(await cache.getList('works-browse:index'), null, 'the Editor ACK sweeps the browse list');
    assert.equal(await cache.getEntity('folder', 'F1'), null, 'the Editor ACK sweeps Folder details');

    /* The base the NEXT edit is measured against. Left behind, a second change
     * is created against a revision the server has already passed -- so the
     * user conflicts with their own previous acknowledgement. */
    const state = (await cache.getEntity('work-people-state', 'W-1')).value;
    const scope = state.scopes.find(s => s.person_id === ED);
    assert.deepEqual(scope, { person_id: ED, role_type: 'Editor', revision: 1, present: true });

    // A removal drops the element and re-derives the columns.
    await offline.reconcileWorkRole({ work_id: 'W-1', person_id: JANE, role_type: 'Author',
        present: false, credit_name: '', server_revision: 2 }, opNow());
    const after = (await cache.getEntity('work', 'W-1')).value;
    assert.equal(after.linked_authors, '');
    assert.equal(after.primary_author, '');
    assert.equal(after.linked_people.length, 1);

    /* An UNREADABLE cache is not "nothing to patch": the operation must replay
     * rather than retire believing it patched what it could not read. */
    const unreadable = withFailingReads(cache, 'getEntitiesByKind');
    const blocked = createPrksOfflineRuntime({ store: unreadable, window: null,
        prksRequest: async () => { throw new Error('no reads'); } });
    assert.equal(await blocked.reconcileWorkRole({ work_id: 'W-1', person_id: ED,
        role_type: 'Reviewer', present: true, credit_name: '', server_revision: 3 }, opNow()), false);
}

/* ---- credit promotion drops the cached Person (#1640) ---- */
async function promotionDropsTheCachedPerson() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    await cache.putEntity('person', JANE, { id: JANE, first_name: 'Jane', last_name: 'Doe', aliases: '',
        works: [], groups: [], field_revisions: globalThis.prksNewPersonFieldRevisions() });
    await cache.putEntity('work', 'W-1', { id: 'W-1', linked_people: [] });
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads'); } });

    assert.equal(await offline.reconcileWorkRole({
        work_id: 'W-1', person_id: JANE, role_type: 'Author', present: true,
        credit_name: 'Mark Twain', server_revision: 1, first_name: 'Jane', last_name: 'Doe',
    }, opNow()), true);
    for (let i = 0; i < 20 && await cache.getEntity('person', JANE); i += 1) {
        await new Promise(resolve => setTimeout(resolve, 1));
    }
    assert.equal(await cache.getEntity('person', JANE), null,
        'a promotion may change the aliases, so the Person is dropped for a reread');
}

/* ---- a GET that began before the acknowledgement must lose ---- */
async function staleRead() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const stale = [{ id: 'W-1', linked_people: [], linked_authors: '', primary_author: '',
        primary_editor: '' }];
    await cache.putList('works-browse:index', JSON.parse(JSON.stringify(stale)), '');
    let release = null;
    const inFlight = new Promise(resolve => { release = resolve; });
    const offline = createPrksOfflineRuntime({ store: cache, window: null, prksRequest: async () => {
        await inFlight;
        return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(stale)) };
    } });
    const reading = offline.readThroughList('works-browse:index', '/api/works?projection=browse',
        { domain: 'works-browse', validate: rows => Array.isArray(rows) });
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 1));
    assert.equal(await offline.reconcileWorkRole({ work_id: 'W-1', person_id: JANE,
        role_type: 'Author', present: true, credit_name: '', server_revision: 1,
        canonical_name: 'Jane Doe' }, opNow()), true);
    release();
    await reading;
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 1));
    /* The Author ACK also sweeps the list, and the older read cannot refill it. */
    assert(await offline._domainCleanup('works-browse'));
    assert.equal(await cache.getList('works-browse:index'), null, 'a stale response cannot beat the acknowledgement');
}

/* #1425: a delayed role ACK never rewrites a newer read. The link is added
 * (revision 2), another device removes it (revision 3), and this browser
 * reads that before the revision-2 ACK arrives. */
async function delayedAcknowledgement() {
    const core = require('../../frontend/js/sync-reconcile.js');
    const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
    const ack = { work_id: 'W-1', person_id: ED, role_type: 'Editor', present: true, credit_name: '',
        first_name: 'Ed', last_name: 'Smith', server_revision: 2 };
    const detail = () => ({ id: 'W-1', title: 'Paper', roles: [] });
    const scopes = revision => ({ work_id: 'W-1', scopes: [{ person_id: ED, role_type: 'Editor', revision, present: false }] });
    const newCache = () => readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test', indexedDB: createFakeIndexedDBFactory() }));
    const runtime = cache => createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    {
        const cache = newCache();
        const offline = runtime(cache);
        const op = opNow();
        await cache.putEntity('work', 'W-1', detail());
        await cache.putEntity('work-people-state', 'W-1', scopes(3));
        assert.equal(await offline.reconcileWorkRole(ack, op), true, 'the operation retires');
        assert.deepEqual((await cache.getEntity('work-people-state', 'W-1')).value, scopes(3),
            'the relationship state never moves back');
        assert.deepEqual((await cache.getEntity('work', 'W-1')).value.roles, [], 'the Work keeps the newer roles');
    }
    {
        const cache = newCache();
        const offline = runtime(cache);
        const op = opNow();
        await cache.putEntity('work', 'W-1', detail());
        await cache.putList('works-browse:index', [{ id: 'W-1', title: 'Paper', linked_people: [] }], '');
        await cache.putEntity('folder', 'F', { id: 'F', works: [{ id: 'W-1', title: 'Paper', linked_people: [] }] });
        assert.equal(await offline.reconcileWorkRole(ack, op), true);
        assert.equal(await cache.getEntity('work', 'W-1'), null, 'an unproven Work is dropped, not rewritten');
        assert.equal(await cache.getList('works-browse:index'), null, 'so is an unproven browse list');
        assert.equal(await cache.getEntity('folder', 'F'), null, 'and an unproven Folder summary');
    }
    {
        const cache = newCache();
        const offline = runtime(cache);
        await cache.putEntity('work', 'W-1', detail());
        await cache.putEntity('work-people-state', 'W-1', scopes(1));
        await cache.putList('works-browse:index', [{ id: 'W-1', title: 'Paper', linked_people: [] }], '');
        const op = opNow();
        assert.equal(await offline.reconcileWorkRole(ack, op), true);
        assert.equal((await cache.getEntity('work', 'W-1')).value.roles[0].person_id, ED, 'a proven ACK applies');
        assert.equal(await cache.getList('works-browse:index'), null,
            'an Editor ACK sweeps the browse list with the patch: a card cannot hold the credit order');
        assert.equal((await cache.getEntity('work-people-state', 'W-1')).value.scopes[0].revision, 2);
    }
    /* A parked owner follows the same rule. */
    {
        let reads = 0;
        globalThis.prksOfflineReadEntity = async kind => {
            if (kind === 'work') reads += 1;
            return { value: core.observe({ id: 'W-1', title: 'Fresh', roles: [] },
                readOrder.watermark()), source: 'server', cachedAt: Date.now() };
        };
        let listener = null;
        globalThis.prksSync = { subscribe: fn => { listener = fn; return () => {}; } };
        require('../../frontend/js/work-role-editor.js');
        const owner = work => {
            const ctx = { destroyed: false, mounted: true, entity: work,
                getEntity: () => ctx.entity, setEntity: (_type, value) => { ctx.entity = value; },
                getResource: () => null, registerCleanup: () => {} };
            return ctx;
        };
        const op = opNow();
        const newer = owner(core.observe({ id: 'W-1', title: 'Held', roles: [] }, readOrder.watermark()));
        globalThis.prksBindOwnerWorkAcknowledgement(newer);
        listener({ acknowledged: ack, operation: 'ADD_WORK_PERSON_ROLE', op });
        await settle();
        assert.equal(reads, 1, 'an unproven parked role ACK re-reads the Work');
        assert.deepEqual(newer.entity.roles, [], 'the parked owner ends on the newer roles');
        assert.equal(newer.entity.title, 'Held', 'and keeps every other field it held');

        /* A metadata ACK replacing the Work while the role re-read is in
         * flight must not lose the role correction. */
        require('../../frontend/js/work-metadata-editor.js');
        const answers = [];
        globalThis.prksOfflineReadEntity = () => new Promise(resolve => answers.push(resolve));
        globalThis.prksReadWorkMetadataState = async () => ({ source: 'server',
            value: { work_id: 'W-1', fields: { title: { revision: 5 } } } });
        const roleOp = opNow();
        const titleOp = opNow();
        const both = owner(core.observe({ id: 'W-1', title: 'Held', roles: [] }, readOrder.watermark()));
        globalThis.prksBindOwnerWorkAcknowledgement(both);
        listener({ acknowledged: ack, operation: 'ADD_WORK_PERSON_ROLE', op: roleOp });
        listener({ acknowledged: { code: 'ACKNOWLEDGED', work_id: 'W-1', field: 'title', value: 'Mine',
            server_revision: 5, changed: true }, operation: 'SET_WORK_METADATA_FIELD', op: titleOp });
        assert.equal(both.entity.roles[0].person_id, ED, 'both ACKs are painted first');
        assert.equal(both.entity.title, 'Mine');
        for (let i = 0; i < 4 && answers.length; i += 1) {
            answers.splice(0).forEach(resolve => resolve({ source: 'server', cachedAt: Date.now(),
                value: core.observe({ id: 'W-1', title: 'Theirs', roles: [] }, readOrder.watermark()) }));
            await settle();
        }
        assert.deepEqual(both.entity.roles, [], 'the displaced role correction still lands');
        assert.equal(both.entity.title, 'Theirs', 'with the title correction');
    }
}

async function main() {
    overlay();
    composition();
    crossFamily();
    personMembership();
    detailRoles();
    personPage();
    await coalescing();
    await creationDependency();
    handlerContract();
    await reconciliation();
    await promotionDropsTheCachedPerson();
    graphOverlay();
    await graphReconciliation();
    await staleRead();
    await delayedAcknowledgement();
    console.log('All ' + checks + ' Work role checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
