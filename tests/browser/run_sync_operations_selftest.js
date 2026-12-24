'use strict';
/* Every operation the server supports passes the page's whole queue: this device can
 * queue it, the page's own runtime sends it, and a refusal ends as a conflict that Sync
 * diagnostics describes with a reason. Argument: JSON of the refusal codes the server's
 * domains name, `projects` for the Research Project ones and `all`. */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');

const ROOT = path.join(__dirname, '../..');
const JS = path.join(ROOT, 'frontend/js');
const CODES = JSON.parse(process.argv[2]);
const SEEDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/sync_envelope_seeds.json'), 'utf8')).envelopes;
// Sent as an ordinary request, never queued.
const ONLINE_ONLY = ['MERGE_WORKS'];
// Any family's request can end with one of these. The user can act on the first group; the second is a fault of the page.
const PROTOCOL = ['INVALID_ENVELOPE', 'UNSATISFIED_DEPENDENCY'];
const PAGE_FAULTS = ['OP_ID_REUSE', 'INVALID_BASE_REVISION', 'UNSUPPORTED_DEPENDENCIES'];
// Not a decision the user made: a refusal drops it.
const DROPPED = ['MARK_WORK_OPENED'];

const answers = new Map();
globalThis.document = { addEventListener() {}, querySelectorAll: () => [] };
globalThis.addEventListener = () => {};
globalThis.prksOfflineRuntimeState = () => 'online';
globalThis.prksOfflineRuntimeSubscribe = observe => { observe(); return () => {}; };
globalThis.prksRequest = async () => ({ ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) });

const page = fs.readFileSync(path.join(ROOT, 'frontend/index.html'), 'utf8');
for (const [, name] of page.matchAll(/src="\/js\/((?:i18n|local-store|python-text|sync-reconcile|[\w-]+-state)\.js)"/g)) {
    require(path.join(JS, name));
}
const createStore = globalThis.createPrksLocalStore;
globalThis.createPrksLocalStore = () => createStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory() });
for (const name of Object.keys(globalThis).filter(key => /^prks\w+SyncHandler$/.test(key))) {
    const handler = globalThis[name];
    const isResult = handler.isResult;
    globalThis[name] = Object.assign({}, handler, { isResult(data, op) {
        answers.set(op.operation, code => isResult.call(handler, code, op) && handler.terminal(code, op));
        return isResult.call(handler, data, op);
    } });
}
require(path.join(JS, 'sync-runtime.js'));
require(path.join(JS, 'sync-diagnostics.js'));

// These codes say what the server holds instead. Every other code is a case of its own.
const DISAGREES = /REVISION|ANNOTATION_EXISTS/;
const DISAGREEMENTS = [
    op => ({ current_value: 'Server value', requested_value: op.payload.value }),
    () => ({ current_preview: 'Server value', current_bytes: 12, requested_bytes: 9 }),
    () => ({ current_preview: 'Server value', current_bytes: 12, requested_bytes: 9,
        current_provider: 'youtube', current_provider_id: 'dQw4w9WgXcQ' }),
    () => ({ current_bytes: 12, requested_bytes: 9 }),
    () => ({ current: { present: true, credit_name: '' }, requested: { present: false, credit_name: '' } }),
    () => ({ current_state: true, requested_state: false }),
    () => ({ fields: ['title'] }),
];
/** The answers the server could give `op` with `code`. A disagreement says what the two sides hold. */
function refusals(op, code) {
    const ids = ['work', 'folder', 'person', 'group', 'playlist', 'tag', 'concept', 'position', 'argument', 'passage',
        'project', 'question', 'link', 'entity'].map(kind => [kind + '_id', op.entity_id]);
    const named = Object.assign(Object.fromEntries(ids), op.payload, { entity_type: op.entity_type, code,
        current_revision: 4, note_kind: { SET_WORK_RESEARCH_NOTE: 'work-research-note',
            SET_WORK_PRIVATE_NOTE: 'work-private-note' }[op.operation] });
    delete named.text;
    return DISAGREES.test(code) ? DISAGREEMENTS.map(shape => Object.assign({}, named, shape(op))) : [named];
}

/** The one queued row, once the page has sent it. The page's own first pass may still run. */
async function refusedRow(store) {
    for (let turn = 0; ; turn += 1) {
        await globalThis.prksSync.wake();
        const [row] = await store.listOperations();
        if (!row || row.status === 'conflict' || row.last_error || turn === 100) return row;
        await new Promise(resolve => { setImmediate(resolve); });
    }
}

(async () => {
    let checks = 0;
    let named = 0;
    const failures = [];
    const check = (ok, message) => { checks += 1; if (!ok) failures.push(message); };
    const { store } = globalThis.prksSync;
    for (const seed of SEEDS.filter(one => !ONLINE_ONLY.includes(one.operation))) {
        const { operation, entity_type, entity_id, payload, base_revision } = seed;
        await store.enqueueOperation({ operation, entity_type, entity_id, payload, base_revision, depends_on: [] });
        const settled = await refusedRow(store);
        if (DROPPED.includes(operation)) {
            check(!settled, operation + ' stays after its refusal');
            continue;
        }
        assert.equal(settled.status, 'conflict', operation + ' is not sent and refused');
        const described = globalThis.prksRefusedChange(settled);
        check(described.what && !described.what.includes(operation), operation + ' has no description');
        const answer = answers.get(operation);
        const reason = result => globalThis.prksRefusedChange(Object.assign({}, settled, { server_result: result })).why;
        for (const code of PROTOCOL) {
            const why = reason({ code });
            check(why && !why.includes(code), operation + ' has no words for ' + code);
        }
        for (const code of PAGE_FAULTS) check(reason({ code }).includes(code), operation + ' does not name ' + code);
        const words = new Map();
        const accepted = CODES[operation.includes('_PROJECT') ? 'projects' : 'all'].filter(code => {
            const outcome = refusals(settled, code).map(answer).find(Boolean);
            if (!outcome || !outcome.conflict) return false;
            const why = reason(outcome.conflict);
            check(why && !why.includes(code), operation + ' has no words for ' + code + ': ' + why);
            const same = words.get(why);
            check(!same || (DISAGREES.test(code) && DISAGREES.test(same)),
                operation + ' has the same words for ' + code + ' and ' + same + ': ' + why);
            words.set(why, code);
            return true;
        });
        named += accepted.length;
        await store.resolveConflict(settled.op_id, false);
        assert.deepEqual(await store.listOperations(), []);
    }
    // One code, another record: each family needs its own words.
    for (const [entity_type, code, word] of [['person-group', 'PARENT_CYCLE', 'group'], ['folder', 'PARENT_CYCLE', 'folder'],
        ['project-question', 'PARENT_CYCLE', 'question'], ['folder', 'PARENT_NOT_FOUND', 'folder'], ['concept', 'PARENT_NOT_FOUND', 'concept']]) {
        const { what, why } = globalThis.prksRefusedChange({ operation: 'NEW_OPERATION', entity_type, payload: {}, server_result: { code } });
        check(why.includes(word), code + ' of a ' + entity_type + ' reads: ' + why);
        check(what.includes('NEW_OPERATION'), 'an operation without a description is named as it is, not as another one: ' + what);
    }
    assert.deepEqual(failures, []);
    assert.ok(named > 100, 'the server answers are the ones the page takes');
    console.log('All ' + checks + ' sync operation checks passed');
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
