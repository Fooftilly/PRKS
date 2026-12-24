'use strict';
/* Every operation the server supports passes the page's whole queue: this device can
 * queue it, the page's own runtime sends it, and a refusal ends as a conflict that Sync
 * diagnostics describes with a reason. Argument: JSON of the refusal codes the server's
 * domains name, `projects` for the Research Project ones and `all`. */
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');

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

const STALE = ['ENTITY_NOT_FOUND', 'REVISION_CONFLICT', 'FUTURE_REVISION'];
const TAG_GONE = ['TAG_DELETED', 'TAG_MERGED'];
const CITED = ['WORK_NOT_FOUND', 'ARGUMENT_SOURCE_VERSION_REQUIRED'];
const TARGETED = ['POSITION_NOT_FOUND', 'TARGET_NOT_FOUND', 'INVALID_VERDICT', 'ARGUMENT_CYCLE'];
const PLACED = ['PARENT_NOT_FOUND', 'PARENT_CYCLE'];
/* What the server can refuse each operation with, from `backend/sync/handlers` and the domain modules they call.
 * The page asks again for ever when a handler does not know its answer. WORK_MERGED and PERSON_MERGED belong to
 * the coordinator, and a Research Project operation takes every code of its domain. */
const REFUSALS = {
    ADD_FOLDER_TAG: [...STALE, ...TAG_GONE],
    ADD_PERSON_GROUP_MEMBER: [...STALE, 'PERSON_NOT_FOUND'],
    ADD_WORK_PERSON_ROLE: [...STALE, 'PERSON_NOT_FOUND', 'ROLE_NOT_PRESENT'],
    ADD_WORK_TAG: [...STALE, ...TAG_GONE],
    CREATE_ARGUMENT: [...CITED, ...TARGETED],
    CREATE_CONCEPT: ['CONCEPT_EXISTS', 'AMBIGUOUS_CONCEPT'],
    CREATE_FOLDER: [...PLACED, 'TITLE_TAKEN'],
    CREATE_PASSAGE: ['ANNOTATION_NOT_FOUND', 'CORRECTED_PASSAGE_NOT_FOUND', 'PAGE_OUT_OF_RANGE', 'SOURCE_CHANGED',
        'SOURCE_NOT_FOUND', 'SOURCE_UNAVAILABLE', 'SOURCE_UNREADABLE', 'TOO_MANY_PASSAGES'],
    CREATE_PDF_ANNOTATION: ['ANNOTATION_EXISTS', 'REVISION_CONFLICT', 'FUTURE_REVISION'],
    CREATE_PERSON: [],
    CREATE_PERSON_GROUP: [...PLACED, 'NAME_TAKEN'],
    CREATE_PLAYLIST: [],
    CREATE_POSITION: [],
    CREATE_TAG: ['NAME_TAKEN'],
    CREATE_WORK: ['FOLDER_NOT_FOUND', 'PERSON_NOT_FOUND', 'PLAYLIST_NOT_FOUND'],
    DELETE_ARGUMENT: ['ARGUMENT_IN_USE', 'ARGUMENT_TARGETED'],
    DELETE_CONCEPT: ['CONCEPT_IN_USE'],
    DELETE_FOLDER: ['FOLDER_HAS_SUBFOLDERS', 'FOLDER_NOT_EMPTY'],
    DELETE_PASSAGE: [],
    DELETE_PDF_ANNOTATION: ['ANNOTATION_EXISTS', 'REVISION_CONFLICT', 'FUTURE_REVISION'],
    DELETE_PERSON: ['PERSON_HAS_LINKS'],
    DELETE_PERSON_GROUP: [],
    DELETE_PLAYLIST: [],
    DELETE_POSITION: ['POSITION_IN_USE'],
    DELETE_TAG: ['TAG_MERGED'],
    DELETE_WORK: [],
    MERGE_TAG: ['ENTITY_NOT_FOUND', ...TAG_GONE],
    REMOVE_FOLDER_TAG: [...STALE, ...TAG_GONE],
    REMOVE_PERSON_GROUP_MEMBER: [...STALE, 'PERSON_NOT_FOUND'],
    REMOVE_WORK_PERSON_ROLE: [...STALE, 'PERSON_NOT_FOUND', 'ROLE_NOT_PRESENT'],
    REMOVE_WORK_TAG: [...STALE, ...TAG_GONE],
    REORDER_PLAYLIST_ITEMS: STALE,
    SET_ARGUMENT_FIELD: STALE,
    SET_ARGUMENT_SOURCES: [...STALE, ...CITED],
    SET_ARGUMENT_TARGETS: [...STALE, ...TARGETED],
    SET_CONCEPT_FIELD: STALE,
    SET_CONCEPT_IDENTITY: [...STALE, 'ALIAS_CONFLICT', 'AMBIGUOUS_CONCEPT', 'CONCEPT_EXISTS'],
    SET_CONCEPT_PARENTS: [...STALE, 'CONCEPT_CYCLE', 'PARENT_NOT_FOUND'],
    SET_FOLDER_FIELD: [...STALE, ...PLACED, 'TITLE_TAKEN'],
    SET_PASSAGE_FIELDS: STALE,
    SET_PDF_ANNOTATION: ['ANNOTATION_EXISTS', 'REVISION_CONFLICT', 'FUTURE_REVISION'],
    SET_PERSON_GROUP_FIELD: [...STALE, ...PLACED, 'NAME_TAKEN'],
    SET_PERSON_METADATA_FIELD: STALE,
    SET_PLAYLIST_FIELD: STALE,
    SET_POSITION_FIELD: STALE,
    SET_WORK_FOLDER: [...STALE, 'FOLDER_NOT_FOUND'],
    SET_WORK_METADATA_FIELD: [...STALE, 'WRONG_OPERATION_FOR_SOURCE'],
    SET_WORK_PERSON_ROLE_CREDIT: [...STALE, 'PERSON_NOT_FOUND', 'ROLE_NOT_PRESENT'],
    SET_WORK_PLAYLIST: [...STALE, 'PLAYLIST_NOT_FOUND'],
    SET_WORK_PRIVATE_NOTE: STALE,
    SET_WORK_RESEARCH_NOTE: STALE,
    SET_WORK_SOURCE: ['ENTITY_NOT_FOUND', 'FUTURE_REVISION', 'INVALID_SOURCE_STATE', 'SOURCE_REVISION_CONFLICT',
        'UNSUPPORTED_SOURCE_TRANSITION'],
};

const answers = new Map();
globalThis.document = { addEventListener() {}, querySelectorAll: () => [] };
globalThis.addEventListener = () => {};
globalThis.prksOfflineRuntimeState = () => 'online';
globalThis.prksOfflineRuntimeSubscribe = observe => { observe(); return () => {}; };
globalThis.prksRequest = async () => ({ ok: false, status: 400, json: async () => ({ code: 'INVALID_ENVELOPE' }) });

const createStore = createPrksLocalStore;
globalThis.createPrksLocalStore = () => createStore({ dbName: 'prks-local-v2:test', indexedDB: createFakeIndexedDBFactory() });
function recordAnswers() {
    for (const name of Object.keys(globalThis).filter(key => /^prks\w+SyncHandler$/.test(key))) {
        const handler = globalThis[name];
        const isResult = handler.isResult;
        globalThis[name] = Object.assign({}, handler, { isResult(data, op) {
            answers.set(op.operation, answer => isResult.call(handler, answer, op) && handler.terminal(answer, op));
            return isResult.call(handler, data, op);
        } });
    }
}
// In the order of the page: the runtime knows only the handlers that are there when it loads.
const page = fs.readFileSync(path.join(ROOT, 'frontend/index.html'), 'utf8');
for (const [, name] of page.matchAll(/src="\/js\/((?:i18n|local-store|python-text|sync-[\w-]+|[\w-]+-state)\.js)"/g)) {
    if (name === 'sync-runtime.js') recordAnswers();
    require(path.join(JS, name));
}

// These codes say what the server holds instead. Every other code is a case of its own.
const DISAGREES = /REVISION|ANNOTATION_EXISTS/;
const adds = op => op.operation.startsWith('ADD_');
const DISAGREEMENTS = [
    op => ({ current_value: 'Server value', requested_value: op.payload.value }),
    () => ({ current_preview: 'Server value', current_bytes: 12, requested_bytes: 9 }),
    () => ({ current_preview: 'Server value', current_bytes: 12, requested_bytes: 9,
        current_provider: 'youtube', current_provider_id: 'dQw4w9WgXcQ' }),
    () => ({ current_bytes: 12, requested_bytes: 9 }),
    () => ({ current: { present: true, credit_name: '' }, requested: { present: false, credit_name: '' } }),
    op => ({ current_state: !adds(op), requested_state: adds(op) }),
    op => ({ current_present: !adds(op), requested_present: adds(op) }),
    () => ({ fields: ['title'] }),
];
/** The answers the server could give `op` with `code`. A disagreement says what the two sides hold. */
function refusals(op, code) {
    const kind = op.entity_type.split('-').pop();
    const named = Object.assign({ [kind + '_id']: op.entity_id }, op.payload, { entity_type: op.entity_type, code,
        current_revision: 4, target_tag_id: 'T-' + 'A'.repeat(32), note_kind: { SET_WORK_RESEARCH_NOTE: 'work-research-note',
            SET_WORK_PRIVATE_NOTE: 'work-private-note' }[op.operation] });
    delete named.text;
    return DISAGREES.test(code) ? DISAGREEMENTS.map(shape => Object.assign({}, named, shape(op))) : [named];
}

// What an acknowledgement says besides the record: `backend/sync/handlers`.
const ACKNOWLEDGES = {
    CREATE_PASSAGE: op => ({ server_revision: 0, passage: { id: op.entity_id, work_id: 'W-1' } }),
    CREATE_WORK: () => ({ folder_id: '', playlist_id: '', role_count: 0 }),
    DELETE_TAG: () => ({ affected_work_ids: [], affected_folder_ids: [] }),
};
/** The acknowledgement of a record that is created or deleted. A deletion never gives the record back. */
function done(op) {
    const kind = op.entity_type.split('-').pop();
    const more = ACKNOWLEDGES[op.operation] || (op.operation.startsWith('CREATE_')
        ? () => ({ [kind]: Object.assign({ id: op.entity_id }, op.payload) }) : () => ({}));
    return Object.assign({ [kind + '_id']: op.entity_id, code: 'ACKNOWLEDGED', changed: true }, more(op));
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
        const project = operation.includes('_PROJECT');
        const accepted = CODES[project ? 'projects' : 'all'].filter(code => {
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
        assert.deepEqual(accepted, [...(project ? CODES.projects : REFUSALS[operation])].sort(),
            operation + ' takes exactly the refusals of the server');
        if (/^(CREATE|DELETE)_(?!P(?:ROJECT|DF))/.test(operation)) check(answer(done(settled)), operation + ' does not take its own acknowledgement');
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
    console.log('All ' + checks + ' sync operation checks passed');
    process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
