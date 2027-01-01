'use strict';
/* A Research Project acknowledgement in the offline cache: an edit is ordered
 * by the revision its record carries; a create, a move and a count are
 * written only into a copy read before the operation was queued. */
require('./lib/virtual_time.js').installVirtualTime();
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_target, key) => (...args) => { checks += 1; return strict[key](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksOfflineStore } = require('../../frontend/js/offline-store.js');
const { createPrksOfflineRuntime } = require('../../frontend/js/offline-runtime.js');
globalThis.prksSyncReconcile = require('../../frontend/js/sync-reconcile.js');
require('../../frontend/js/work-metadata-state.js');
const state = require('../../frontend/js/project-state.js');

const later = () => new Promise(resolve => setTimeout(resolve, 3));
const readOrder = require('./lib/read_order.js');
readOrder.install();

const ID = 'RP-1';
const INDEX = [state.PRKS_PROJECT_INDEX_KIND, state.PRKS_PROJECT_INDEX_ID];
const STAMP = '2026-12-07 12:00:00';

function setup() {
    const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
        indexedDB: createFakeIndexedDBFactory() }));
    const offline = createPrksOfflineRuntime({ store: cache, window: null,
        prksRequest: async () => { throw new Error('no reads in this scenario'); } });
    return { cache, offline };
}

const question = (id, revision, statement) => ({ id, parent_question_id: null, kind: 'question', statement,
    notes: '', state: 'open', resolution: '', order_index: 0, revision, created_at: STAMP, updated_at: STAMP });
const project = (revision, title, questions) => ({ id: ID, title, purpose: '', description: '', scope: '',
    state: 'active', revision, created_at: STAMP, updated_at: STAMP, questions: questions || [], links: [] });
const queued = (operation, type, id, payload) => readOrder.operation({ op_id: 'op-' + operation + '-' + id,
    operation, entity_type: type, entity_id: id, payload });
const added = id => queued('CREATE_PROJECT_QUESTION', 'project-question', id, { project_id: ID,
    parent_question_id: null, kind: 'question', statement: 'Added?', notes: '', state: 'open', resolution: '' });
const ACK = { code: 'ACKNOWLEDGED', changed: true };
const held = async (cache, kind, id) => {
    const entry = await cache.getEntity(kind, id);
    return entry ? entry.value : null;
};

async function edits() {
    /* A copy read at revision 2 keeps its title when the answer for revision 1 is late. */
    const { cache, offline } = setup();
    const op = queued('SET_PROJECT_FIELDS', 'project', ID, { fields: { title: 'Older' } });
    await later();
    await cache.putEntity('project', ID, project(2, 'Newer', [question('RQ-1', 3, 'Newer?')]), '');
    await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(2, 'Newer'))], '');
    assert(await offline.reconcileProjectOperation({ ...ACK, project_id: ID, server_revision: 1 }, op));
    assert.equal((await held(cache, 'project', ID)).title, 'Newer');
    assert.equal((await held(cache, ...INDEX))[0].title, 'Newer');

    const nested = queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
        { project_id: ID, fields: { statement: 'Older?' } });
    assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-1', server_revision: 2 }, nested));
    assert.equal((await held(cache, 'project', ID)).questions[0].statement, 'Newer?');

    /* A newer answer applies whenever the copy was read. */
    assert(await offline.reconcileProjectOperation({ ...ACK, project_id: ID, server_revision: 3 }, op));
    assert.deepEqual([(await held(cache, 'project', ID)).title, (await held(cache, 'project', ID)).revision],
        ['Older', 3]);
    assert.deepEqual([(await held(cache, ...INDEX))[0].title, (await held(cache, ...INDEX))[0].revision],
        ['Older', 3]);

    /* A changed text changes no link; a deleted question takes its links along. */
    const highlights = offline.currentDomainGeneration('highlights');
    assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-1', server_revision: 4 }, nested));
    assert.equal(offline.currentDomainGeneration('highlights'), highlights);
    assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-9', server_revision: 1 },
        queued('DELETE_PROJECT_QUESTION', 'project-question', 'RQ-9', { project_id: ID })));
    assert.notEqual(offline.currentDomainGeneration('highlights'), highlights);

    /* An answer that skips a revision, or changed nothing at a newer one, proves another writer: read again. */
    assert(await offline.reconcileProjectOperation({ ...ACK, project_id: ID, server_revision: 5 }, op));
    assert.equal(await held(cache, 'project', ID), null);
    assert.equal(await held(cache, ...INDEX), null);
    await cache.putEntity('project', ID, project(5, 'Older', [question('RQ-1', 3, 'Newer?')]), '');
    assert(await offline.reconcileProjectOperation(
        { ...ACK, changed: false, question_id: 'RQ-1', server_revision: 4 }, nested));
    assert.equal(await held(cache, 'project', ID), null);
}

async function creates() {
    /* Read before the operation: the question and its count are written. */
    {
        const { cache, offline } = setup();
        await cache.putEntity('project', ID, project(1, 'Held'), '');
        await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(1, 'Held'))], '');
        const stored = await cache.getEntity('project', ID);
        await later();
        const op = added('RQ-2');
        assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-2' }, op));
        const after = await cache.getEntity('project', ID);
        assert.deepEqual(after.value.questions.map(q => q.id), ['RQ-2']);
        assert.deepEqual(after.readOrder, stored.readOrder, 'the copy is still only as new as its read');
        assert.equal((await held(cache, ...INDEX))[0].question_count, 1);
        /* The answer again, as a replay gives it: nothing moves. */
        assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-2' }, op));
        assert.equal((await held(cache, 'project', ID)).questions.length, 1);
        assert.equal((await held(cache, ...INDEX))[0].question_count, 1);
    }
    /* Read after the operation and without the question: it may have been deleted since. */
    {
        const { cache, offline } = setup();
        const op = added('RQ-2');
        await later();
        await cache.putEntity('project', ID, project(1, 'Held'), '');
        await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(1, 'Held'))], '');
        assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-2' }, op));
        assert.equal(await cache.getEntity('project', ID), null, 'an unproven Project is dropped');
        assert.equal(await cache.getEntity(...INDEX), null, 'and a list whose count it cannot state');
    }
    /* Read after the operation and with the question: kept as read. */
    {
        const { cache, offline } = setup();
        const op = added('RQ-2');
        await later();
        await cache.putEntity('project', ID, project(1, 'Held', [question('RQ-2', 4, 'Reworded?')]), '');
        assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-2' }, op));
        assert.equal((await held(cache, 'project', ID)).questions[0].statement, 'Reworded?');
    }
}

async function wholeProjects() {
    /* A Project made offline is readable from its acknowledgements alone. */
    const { cache, offline } = setup();
    await cache.putEntity(...INDEX, [], '');
    await later();
    const create = queued('CREATE_PROJECT', 'project', ID,
        { title: 'Made offline', purpose: '', description: '', scope: '', state: 'active' });
    const op = added('RQ-2');
    assert(await offline.reconcileProjectOperation({ ...ACK, project_id: ID }, create));
    assert(await offline.reconcileProjectOperation({ ...ACK, question_id: 'RQ-2' }, op));
    assert.deepEqual((await held(cache, 'project', ID)).questions.map(q => q.id), ['RQ-2']);
    assert.deepEqual((await held(cache, ...INDEX)).map(row => [row.title, row.question_count]), [['Made offline', 1]]);

    /* A replayed creation does not reset a Project read since. */
    await cache.putEntity('project', ID, project(5, 'Renamed since'), '');
    assert(await offline.reconcileProjectOperation({ ...ACK, changed: false, project_id: ID }, create));
    assert.equal((await held(cache, 'project', ID)).title, 'Renamed since');

    const remove = queued('DELETE_PROJECT', 'project', ID, {});
    assert(await offline.reconcileProjectOperation({ ...ACK, project_id: ID }, remove));
    assert.equal(await cache.getEntity('project', ID), null);
    assert.equal(await held(cache, ...INDEX), null, 'a deletion can change the link counts of other rows');
}

async function linkedRecords() {
    /* A change to a record that links name: no held Project is proven to show it. */
    const cases = [
        [o => o.reconcileDeletedWork, { work_id: 'W-00000001' }, queued('DELETE_WORK', 'work', 'W-00000001', {})],
        [o => o.reconcileWorkField, { work_id: 'W-00000001', field: 'title', value: 'Renamed', server_revision: 2 },
            queued('SET_WORK_METADATA_FIELD', 'work', 'W-00000001', { field: 'title', value: 'Renamed' })],
        [o => o.reconcileMergedWork, { work_id: 'W-00000001', target_work_id: 'W-00000002' }, null],
    ];
    for (const [pick, result, op] of cases) {
        const { cache, offline } = setup();
        await cache.putEntity('project', ID, project(1, 'Held'), '');
        await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(1, 'Held'))], '');
        await later();
        await pick(offline)(result, op);
        await later();
        assert.equal(await held(cache, 'project', ID), null);
        assert.equal(await held(cache, ...INDEX), null);
    }
    /* A merge moves the links of the record that goes to the record that stays. */
    const merges = [
        [o => o.reconcileMergedWork, { work_id: 'W-00000001', target_work_id: 'W-00000002' }, 'work:W-00000002'],
        [o => o.reconcileMergedPerson, { person_id: 'P-00000001', target_person_id: 'P-00000002' }, 'person:P-00000002'],
    ];
    for (const [pick, result, key] of merges) {
        const { cache, offline } = setup();
        await cache.putEntity('project-references', key, [], '');
        await later();
        await pick(offline)(result);
        await later();
        assert.equal(await held(cache, 'project-references', key), null, key);
    }
    /* A field that no link shows keeps the copies. */
    const { cache, offline } = setup();
    await cache.putEntity('project', ID, project(1, 'Held'), '');
    await later();
    await offline.reconcileWorkField({ work_id: 'W-00000001', field: 'abstract', value: 'Text', server_revision: 2 },
        queued('SET_WORK_METADATA_FIELD', 'work', 'W-00000001', { field: 'abstract', value: 'Text' }));
    await later();
    assert.equal((await held(cache, 'project', ID)).title, 'Held');
}

/* A Project that links a question of another Project shows that question:
 * the copies of the other Projects go when the question is deleted or named again. */
async function linkedQuestions() {
    const other = (id, target) => Object.assign(project(1, 'Other'), { id, links: [{ id: 'RL-9', question_id: null,
        role: 'related', target, locator: '', note: '', revision: 0, created_at: STAMP, updated_at: STAMP }] });
    const toQuestion = { type: 'question', id: 'RQ-1', label: 'Old?', kind: 'question', project_id: ID,
        project_title: 'Held' };
    const cases = [
        [queued('DELETE_PROJECT_QUESTION', 'project-question', 'RQ-1', { project_id: ID }), { question_id: 'RQ-1' }, true],
        [queued('DELETE_PROJECT', 'project', ID, {}), { project_id: ID }, true],
        [queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
            { project_id: ID, fields: { statement: 'New?' } }), { question_id: 'RQ-1', server_revision: 1 }, false],
        [queued('SET_PROJECT_FIELDS', 'project', ID, { fields: { title: 'Named again' } }),
            { project_id: ID, server_revision: 2 }, false],
        [queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
            { project_id: ID, fields: { notes: 'No link shows this' } }), { question_id: 'RQ-1', server_revision: 1 }, null],
    ];
    for (const [op, result, counted] of cases) {
        const { cache, offline } = setup();
        await cache.putEntity('project', ID, project(1, 'Held', [question('RQ-1', 0, 'Old?')]), '');
        await cache.putEntity('project', 'RP-2', other('RP-2', toQuestion), '');
        await cache.putEntity('project', 'RP-3', other('RP-3', { type: 'work', id: 'W-00000001', label: 'A Work',
            kind: null, project_id: null, project_title: null }), '');
        await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(1, 'Held'))], '');
        await later();
        assert(await offline.reconcileProjectOperation({ ...ACK, ...result }, op));
        await later();
        assert.equal(await held(cache, 'project', 'RP-2') === null, counted !== null, op.operation);
        assert.equal(await held(cache, 'project', 'RP-3') === null, counted !== null,
            'no scan proves which Projects hold such a link: ' + op.operation);
        if (counted === false) assert.notEqual(await held(cache, 'project', ID), null, 'the acknowledged copy stays');
        if (counted === true) assert.equal(await held(cache, ...INDEX), null, 'its link count changed');
        if (counted === false) assert.notEqual(await held(cache, ...INDEX), null);
    }
}

/* A read of another Project can be on its way while the acknowledgement
 * commits, in this page or in another: its answer is older than the change. */
async function readsOnTheirWay() {
    const other = Object.assign(project(1, 'Other'), { id: 'RP-2', links: [{ id: 'RL-9', question_id: null,
        role: 'related', target: { type: 'question', id: 'RQ-1', label: 'Old?', kind: 'question', project_id: ID,
            project_title: 'Held' }, locator: '', note: '', revision: 0, created_at: STAMP, updated_at: STAMP }] });
    const cases = [
        [queued('DELETE_PROJECT_QUESTION', 'project-question', 'RQ-1', { project_id: ID }), { question_id: 'RQ-1' }],
        [queued('DELETE_PROJECT', 'project', ID, {}), { project_id: ID }],
        [queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
            { project_id: ID, fields: { statement: 'New?' } }), { question_id: 'RQ-1', server_revision: 1 }],
        [queued('SET_PROJECT_FIELDS', 'project', ID, { fields: { title: 'Named again' } }),
            { project_id: ID, server_revision: 2 }],
    ];
    for (const [op, result] of cases) {
        for (const samePage of [true, false]) {
            const cache = readOrder.stamp(createPrksOfflineStore({ dbName: 'prks-offline-v2:test',
                indexedDB: createFakeIndexedDBFactory() }));
            let answer = null;
            const page = () => createPrksOfflineRuntime({ store: cache, window: null, prksRequest: async () => {
                const body = await new Promise(resolve => { answer = resolve; });
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
                    headers: { get: () => 'application/json' } };
            } });
            const reader = page();
            const sender = samePage ? reader : page();
            await cache.putEntity('project', ID, project(1, 'Held', [question('RQ-1', 0, 'Old?')]), '');
            const late = reader.readThroughEntity('project', 'RP-2', '/api/projects/RP-2', { domain: 'projects' });
            for (let i = 0; i < 20 && !answer; i += 1) await later();
            assert(await sender.reconcileProjectOperation({ ...ACK, ...result }, op));
            for (let i = 0; i < 10; i += 1) await later();
            answer(other);
            assert.equal((await late).source, 'server');
            for (let i = 0; i < 20; i += 1) await later();
            assert.equal(await held(cache, 'project', 'RP-2'), null,
                op.operation + (samePage ? ' in this page' : ' in another page'));
        }
    }
}

/* What a live page shows for an unproven copy keeps the revision it was read at. */
function unprovenCopies() {
    const read = project(0, 'A');
    const op = queued('SET_PROJECT_FIELDS', 'project', ID, { fields: { purpose: 'P' } });
    const answer = { ...ACK, changed: false, project_id: ID, server_revision: 2 };
    const plan = state.prksPlanProjectAcknowledgement(read, op, answer, true);
    assert.deepEqual([plan.action, plan.value.purpose, plan.value.revision], ['drop', 'P', 0]);
    const rows = state.prksPlanProjectIndexAcknowledgement([state.prksProjectSummaryOf(read)], op, answer, true, plan);
    assert.deepEqual([rows.action, rows.value[0].revision], ['drop', 0]);

    /* A list read before another device resolved the question does not count the reopening twice. */
    const resolved = project(3, 'Held', [Object.assign(question('RQ-1', 1, 'Open?'), { state: 'resolved' })]);
    const reopen = queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
        { project_id: ID, fields: { state: 'open' } });
    const reopened = state.prksPlanProjectAcknowledgement(resolved, reopen,
        { ...ACK, question_id: 'RQ-1', server_revision: 2 }, true);
    assert.equal(reopened.action, 'write');
    const earlier = state.prksProjectSummaryOf(project(2, 'Held', [question('RQ-1', 0, 'Open?')]));
    assert.equal(earlier.open_question_count, 1);
    const counted = state.prksPlanProjectIndexAcknowledgement([earlier], reopen,
        { ...ACK, question_id: 'RQ-1', server_revision: 2 }, true, reopened);
    assert.deepEqual([counted.action, counted.value[0].open_question_count], ['keep', 1]);
    const shared = state.prksPlanProjectIndexAcknowledgement([state.prksProjectSummaryOf(resolved)], reopen,
        { ...ACK, question_id: 'RQ-1', server_revision: 2 }, true, reopened);
    assert.deepEqual([shared.action, shared.value[0].open_question_count], ['write', 1]);

    /* A detail read after a later edit keeps its state. A list read before the
     * acknowledged change still counts the question as open. */
    const resolve = queued('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1',
        { project_id: ID, fields: { state: 'resolved' } });
    const resolvedAnswer = { ...ACK, question_id: 'RQ-1', server_revision: 1 };
    const later = project(3, 'Held', [Object.assign(question('RQ-1', 2, 'Open?'), { state: 'resolved' })]);
    const superseded = state.prksPlanProjectAcknowledgement(later, resolve, resolvedAnswer, true);
    assert.equal(superseded.action, 'keep');
    const stale = state.prksPlanProjectIndexAcknowledgement([earlier], resolve, resolvedAnswer, true, superseded);
    assert.equal(stale.action, 'drop', 'a list that counts differently from the kept detail is read again');
    const level = state.prksPlanProjectIndexAcknowledgement([state.prksProjectSummaryOf(later)], resolve,
        resolvedAnswer, true, superseded);
    assert.equal(level.action, 'keep', 'a list that counts as the kept detail does stays');

    /* A detail read after another device deleted the question keeps what it
     * holds. A list read before that still counts the question. */
    const remove = queued('DELETE_PROJECT_QUESTION', 'project-question', 'RQ-1', { project_id: ID });
    const unchanged = { ...ACK, changed: false, question_id: 'RQ-1' };
    const emptied = project(3, 'Held');
    const already = state.prksPlanProjectAcknowledgement(emptied, remove, unchanged, true);
    assert.equal(already.action, 'keep');
    assert.equal(state.prksPlanProjectIndexAcknowledgement([earlier], remove, unchanged, true, already).action, 'drop',
        'a list that counts a question the kept detail lacks is read again');
    assert.equal(state.prksPlanProjectIndexAcknowledgement([state.prksProjectSummaryOf(emptied)], remove, unchanged,
        true, already).action, 'keep');

    /* An edit that changes no count of the detail still shows a list that counts differently. */
    const again = state.prksPlanProjectAcknowledgement(resolved, queued('SET_PROJECT_QUESTION_FIELDS',
        'project-question', 'RQ-1', { project_id: ID, fields: { state: 'resolved' } }),
    { ...ACK, changed: false, question_id: 'RQ-1', server_revision: 1 }, true);
    assert.equal(again.action, 'write');
    assert.equal(state.prksPlanProjectIndexAcknowledgement([earlier], resolve,
        { ...ACK, changed: false, question_id: 'RQ-1', server_revision: 1 }, true, again).action, 'drop',
    'a list that counts differently from the detail before and after is read again');

    /* A question named again names the links to it. */
    const linked = Object.assign(project(1, 'Held', [question('RQ-1', 0, 'Old?')]), { links: [{ id: 'RL-1',
        question_id: null, role: 'related', target: { type: 'question', id: 'RQ-1', label: 'Old?', kind: 'question',
            project_id: ID, project_title: 'Held' }, locator: '', note: '', revision: 0, created_at: STAMP,
        updated_at: STAMP }] });
    const renamed = state.prksPlanProjectAcknowledgement(linked, queued('SET_PROJECT_QUESTION_FIELDS',
        'project-question', 'RQ-1', { project_id: ID, fields: { statement: 'New?', kind: 'open_problem' } }),
    { ...ACK, question_id: 'RQ-1', server_revision: 1 }, true);
    assert.deepEqual([renamed.action, renamed.value.links[0].target.label, renamed.value.links[0].target.kind],
        ['write', 'New?', 'open_problem']);

    /* A Project named again names itself beside the links to its own questions. */
    const titled = state.prksPlanProjectAcknowledgement(linked, queued('SET_PROJECT_FIELDS', 'project', ID,
        { fields: { title: 'Named again' } }), { ...ACK, project_id: ID, server_revision: 2 }, true);
    assert.deepEqual([titled.action, titled.value.links[0].target.project_title], ['write', 'Named again']);

    /* The server kept another device's equal link, and this copy has not read it:
     * the page shows no link under the id the server discarded. */
    const twin = queued('CREATE_PROJECT_LINK', 'project-link', 'RL-local',
        { project_id: ID, target: { type: 'work', id: 'W-00000001' }, role: 'related' });
    for (const first of [true, false]) {
        const kept = state.prksPlanProjectAcknowledgement(read, twin,
            { ...ACK, changed: false, link_id: 'RL-local', stored_link_id: 'RL-kept' }, first);
        assert.deepEqual([kept.action, kept.value.links], ['drop', []]);
    }

    /* A move answered late keeps a copy whose link already holds a later move. */
    const passageLink = (target, revision) => ({ id: 'RL-1', question_id: null, role: 'related',
        target: { type: 'passage', id: target, label: target, kind: null, project_id: null, project_title: null },
        locator: '', note: '', revision, created_at: STAMP, updated_at: STAMP });
    const movedOn = Object.assign(project(4, 'Moved'), { links: [passageLink('PS-C', 2)] });
    const move = queued('MOVE_PROJECT_LINK', 'project-link', 'RL-1', { project_id: ID, passage_id: 'PS-B' });
    const lateMove = state.prksPlanProjectAcknowledgement(movedOn, move,
        { ...ACK, link_id: 'RL-1', project_id: ID, server_revision: 1 }, true);
    assert.deepEqual([lateMove.action, lateMove.value.links[0].target.id], ['keep', 'PS-C']);
    const movedFrom = Object.assign(project(4, 'Moved'), { links: [passageLink('PS-A', 0)] });
    const current = state.prksPlanProjectAcknowledgement(movedFrom, move,
        { ...ACK, link_id: 'RL-1', project_id: ID, server_revision: 1 }, true);
    assert.deepEqual([current.action, current.value.links[0].target.id], ['drop', 'PS-B']);

    /* A creation whose Project the server no longer holds shows no Project and no list row. */
    const born = queued('CREATE_PROJECT', 'project', ID, { title: 'Short-lived' });
    const gone = { ...ACK, project_id: ID, project_absent: true };
    assert.deepEqual(state.prksPlanProjectAcknowledgement(null, born, gone, false),
        { action: 'keep', value: null, before: null });
    assert.deepEqual(state.prksPlanProjectIndexAcknowledgement([], born, gone, false, null),
        { action: 'drop', value: [] });
    /* The server's answer decides, not an older note on the operation. */
    const there = state.prksPlanProjectAcknowledgement(null, { ...born, read_absent: true },
        { ...ACK, project_id: ID, project_absent: false }, false);
    assert.deepEqual([there.action, there.value.title], ['write', 'Short-lived']);
}

/* A queued link to a Passage shows a shortened place. Only the server's
 * answer holds the whole one, so no acknowledged copy keeps the short one. */
async function passageLinks() {
    const PLACE = { title: 'Passage', quote: 'The first words', work_id: 'W-00000001', work_title: 'A Work',
        asset_id: 'A-1', page_index_start: 2, page_index_end: 2, page_label_start: '', page_label_end: '' };
    const link = (type, id, shown) => Object.assign(queued('CREATE_PROJECT_LINK', 'project-link', 'RL-' + type,
        { project_id: ID, question_id: null, role: 'related', target: { type, id }, locator: '', note: '' }),
    { local_context: shown });
    const { cache, offline } = setup();
    await cache.putEntity('project', ID, project(1, 'Held'), '');
    await cache.putEntity(...INDEX, [state.prksProjectSummaryOf(project(1, 'Held'))], '');
    await later();
    const op = link('passage', 'PS-' + 'F'.repeat(32), { label: 'Passage', passage: PLACE });
    const answer = { ...ACK, link_id: op.entity_id, stored_link_id: op.entity_id, project_id: ID };
    const plan = state.prksPlanProjectAcknowledgement(project(1, 'Held'), op, answer, true);
    assert.deepEqual([plan.action, plan.value.links[0].target.passage], ['drop', PLACE],
        'a live page still shows the place it queued');
    assert(await offline.reconcileProjectOperation(answer, op));
    assert.equal(await held(cache, 'project', ID), null, 'the next offline read does not show the short place');
    assert.equal(await held(cache, ...INDEX), null);

    const work = link('work', 'W-00000001', { label: 'A Work' });
    const written = state.prksPlanProjectAcknowledgement(project(1, 'Held'), work,
        { ...answer, link_id: work.entity_id, stored_link_id: work.entity_id }, true);
    assert.deepEqual([written.action, written.value.links[0].target.label], ['write', 'A Work']);
}

async function main() {
    unprovenCopies();
    await linkedQuestions();
    await readsOnTheirWay();
    await linkedRecords();
    await edits();
    await creates();
    await wholeProjects();
    await passageLinks();
    console.log('All ' + checks + ' Research Project ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
