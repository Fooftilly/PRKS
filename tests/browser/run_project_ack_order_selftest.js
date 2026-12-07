'use strict';
/* A Research Project acknowledgement in the offline cache: an edit is ordered
 * by the revision its record carries; a create, a move and a count are
 * written only into a copy read before the operation was queued. */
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
    assert.deepEqual(await held(cache, ...INDEX), []);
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
    /* A field that no link shows keeps the copies. */
    const { cache, offline } = setup();
    await cache.putEntity('project', ID, project(1, 'Held'), '');
    await later();
    await offline.reconcileWorkField({ work_id: 'W-00000001', field: 'abstract', value: 'Text', server_revision: 2 },
        queued('SET_WORK_METADATA_FIELD', 'work', 'W-00000001', { field: 'abstract', value: 'Text' }));
    await later();
    assert.equal((await held(cache, 'project', ID)).title, 'Held');
}

async function main() {
    await linkedRecords();
    await edits();
    await creates();
    await wholeProjects();
    console.log('All ' + checks + ' Research Project ACK ordering checks passed');
}

main().then(() => process.exit(0)).catch(error => { console.error(error); process.exit(1); });
