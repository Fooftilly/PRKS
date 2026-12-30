'use strict';
/* Research Projects through the real browser queue (local-store.js), drain
 * (sync-runtime.js) and overlays and ACK reconciliation (project-state.js),
 * against a server double that answers as backend/domain/projects/operations.py
 * and the ledger do.
 *
 * Named cases come first. Generated sequences follow: each step is a page
 * action (create, edit, move, delete, link), a reload, a drain with lost
 * responses, or a change another device made. After each step:
 * - an op_id sent again carries the same envelope, and the server applies it
 *   at most once;
 * - while no other device changed anything, the Project the page shows
 *   (the cached copy with the queue applied) equals the server's copy with
 *   the queue applied.
 * Then every fault heals, refusals are resolved and the queue drains: it MUST
 * be empty, and a cached Project no other device changed MUST equal the
 * server's.
 *
 * PRKS_PROJECT_SEED and PRKS_PROJECT_RUNS choose the sequences.
 */
const strict = require('assert/strict');
let checks = 0;
const assert = new Proxy(function (...args) { checks += 1; return strict(...args); },
    { get: (_t, k) => (...args) => { checks += 1; return strict[k](...args); } });
const { createFakeIndexedDBFactory } = require('./lib/fake_indexeddb.js');
const { createPrksLocalStore } = require('../../frontend/js/local-store.js');
require('../../frontend/js/sync-runtime.js');
const core = require('../../frontend/js/sync-reconcile.js');
const state = require('../../frontend/js/project-state.js');

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => (ms ? realSetTimeout(fn, ms, ...args) : setImmediate(fn, ...args));

function rng(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const clone = value => JSON.parse(JSON.stringify(value));
const ENVELOPE = ['op_id', 'device_id', 'operation', 'entity_type', 'entity_id', 'payload', 'base_revision',
    'occurred_at', 'created_at', 'depends_on'];

/* ---- the server ---- */

function createServer(known, mergedAway, corrected) {
    const records = new Set(known);
    const merged = new Map(mergedAway || []);
    /* A correcting Passage id -> the Passage it corrects. */
    const corrections = new Map(corrected || []);
    const projects = new Map();
    const ledger = new Map();
    const applied = new Map();
    const ack = (result, changed, extra) => [200, Object.assign(result, { code: 'ACKNOWLEDGED', changed }, extra || {})];
    const refuse = (status, result, code, extra) => [status, Object.assign(result, { code }, extra || {})];

    function stale(result, base, record, changes) {
        const differing = Object.keys(changes).filter(name => record[name] !== changes[name]).sort();
        if (base > record.revision) return refuse(400, result, 'FUTURE_REVISION', { current_revision: record.revision });
        if (base < record.revision && differing.length) {
            return refuse(409, result, 'REVISION_CONFLICT', { current_revision: record.revision, fields: differing });
        }
        return differing;
    }
    function edited(result, record, differing, changes) {
        const before = record.revision;
        if (differing.length) {
            Object.assign(record, changes);
            record.revision += 1;
        }
        return ack(result, differing.length > 0, { server_revision: before + (differing.length ? 1 : 0) });
    }
    const sameLink = (link, p) => link.question_id === p.question_id && link.role === p.role &&
        link.locator === p.locator && link.target.type === p.target.type && link.target.id === p.target.id;
    function subtree(project, questionId) {
        const gone = new Set([questionId]);
        for (let grew = true; grew;) {
            grew = false;
            for (const q of project.questions) {
                if (q.parent_question_id && gone.has(q.parent_question_id) && !gone.has(q.id)) {
                    gone.add(q.id);
                    grew = true;
                }
            }
        }
        return gone;
    }
    function removeQuestion(project, questionId) {
        const gone = subtree(project, questionId);
        project.questions = project.questions.filter(q => !gone.has(q.id));
        project.links = project.links.filter(link => !(link.question_id && gone.has(link.question_id)) &&
            !(link.target.type === 'question' && gone.has(link.target.id)));
    }
    const ordered = rows => rows.slice().sort((a, b) => a.order_index - b.order_index || (a.id < b.id ? -1 : 1));

    function apply(op) {
        const p = op.payload;
        const id = op.entity_id;
        const project = projects.get(op.entity_type === 'project' ? id : p.project_id);
        switch (op.operation) {
            case 'CREATE_PROJECT': {
                if (projects.has(id)) return ack({ project_id: id }, false);
                projects.set(id, Object.assign({ id, revision: 0, color: '', symbol: '', questions: [], links: [] }, p));
                return ack({ project_id: id }, true);
            }
            case 'SET_PROJECT_FIELDS': {
                const result = { project_id: id };
                if (!project) return refuse(404, result, 'ENTITY_NOT_FOUND');
                const differing = stale(result, op.base_revision, project, p.fields);
                return Array.isArray(differing) && typeof differing[0] !== 'number'
                    ? edited(result, project, differing, p.fields) : differing;
            }
            case 'DELETE_PROJECT':
                return ack({ project_id: id }, projects.delete(id));
            case 'CREATE_PROJECT_QUESTION': {
                const result = { question_id: id, project_id: p.project_id };
                if (!project) return refuse(404, result, 'PROJECT_NOT_FOUND');
                if (project.questions.some(q => q.id === id)) return ack(result, false);
                if (p.parent_question_id !== null && !project.questions.some(q => q.id === p.parent_question_id)) {
                    return refuse(400, result, 'PARENT_NOT_FOUND');
                }
                const next = project.questions.reduce((max, q) => Math.max(max, q.order_index), -1) + 1;
                project.questions.push({ id, parent_question_id: p.parent_question_id, kind: p.kind,
                    statement: p.statement, notes: p.notes, state: p.state, resolution: p.resolution,
                    order_index: next, revision: 0 });
                return ack(result, true);
            }
            case 'SET_PROJECT_QUESTION_FIELDS': {
                const result = { question_id: id, project_id: p.project_id };
                const question = project && project.questions.find(q => q.id === id);
                if (!question) return refuse(404, result, 'ENTITY_NOT_FOUND');
                const differing = stale(result, op.base_revision, question, p.fields);
                return typeof differing[0] === 'number' ? differing : edited(result, question, differing, p.fields);
            }
            case 'MOVE_PROJECT_QUESTION': {
                const result = { question_id: id, project_id: p.project_id };
                const question = project && project.questions.find(q => q.id === id);
                if (!question) return refuse(404, result, 'ENTITY_NOT_FOUND');
                const siblings = ordered(project.questions.filter(q =>
                    q.parent_question_id === question.parent_question_id && (p.kind === null || q.kind === p.kind)));
                const ids = siblings.map(q => q.id);
                if (!ids.includes(id) || (p.after_question_id !== null && !ids.includes(p.after_question_id))) {
                    return refuse(409, result, 'ORDER_CHANGED');
                }
                const rest = ids.filter(other => other !== id);
                const at = p.after_question_id === null ? 0 : rest.indexOf(p.after_question_id) + 1;
                const desired = rest.slice(0, at).concat([id], rest.slice(at));
                if (desired.join() === ids.join()) return ack(result, false);
                const places = siblings.map(q => q.order_index);
                desired.forEach((questionId, i) => {
                    project.questions.find(q => q.id === questionId).order_index = places[i];
                });
                return ack(result, true);
            }
            case 'DELETE_PROJECT_QUESTION': {
                const result = { question_id: id, project_id: p.project_id };
                if (!project || !project.questions.some(q => q.id === id)) return ack(result, false);
                removeQuestion(project, id);
                return ack(result, true);
            }
            case 'CREATE_PROJECT_LINK': {
                const result = { link_id: id, project_id: p.project_id };
                if (!project) return refuse(404, result, 'PROJECT_NOT_FOUND');
                if (project.links.some(link => link.id === id)) return ack(result, false, { stored_link_id: id });
                if (p.question_id !== null && !project.questions.some(q => q.id === p.question_id)) {
                    return refuse(404, result, 'QUESTION_NOT_FOUND');
                }
                const known = p.target.type === 'question'
                    ? Array.from(projects.values()).some(other => other.questions.some(q => q.id === p.target.id))
                    : records.has(p.target.id);
                if (!known) return refuse(404, result, 'TARGET_NOT_FOUND');
                const twin = project.links.find(link => sameLink(link, p));
                if (twin) {
                    if (p.note && p.note !== twin.note) return refuse(409, result, 'DUPLICATE_LINK');
                    return ack(result, false, { stored_link_id: twin.id });
                }
                project.links.push({ id, question_id: p.question_id, role: p.role,
                    target: { type: p.target.type, id: p.target.id }, locator: p.locator, note: p.note, revision: 0 });
                return ack(result, true, { stored_link_id: id });
            }
            case 'SET_PROJECT_LINK_FIELDS': {
                const result = { link_id: id, project_id: p.project_id };
                const link = project && project.links.find(held => held.id === id);
                if (!link) return refuse(404, result, 'ENTITY_NOT_FOUND');
                const differing = stale(result, op.base_revision, link, p.fields);
                if (typeof differing[0] === 'number') return differing;
                const after = Object.assign({}, link, p.fields);
                if ((after.role !== link.role || after.locator !== link.locator) &&
                    project.links.some(other => other !== link && sameLink(other, after))) {
                    return refuse(409, result, 'DUPLICATE_LINK');
                }
                return edited(result, link, differing, p.fields);
            }
            case 'MOVE_PROJECT_LINK': {
                const result = { link_id: id, project_id: p.project_id };
                const link = project && project.links.find(held => held.id === id);
                if (!link) return refuse(404, result, 'ENTITY_NOT_FOUND');
                if (link.target.type !== 'passage') return refuse(400, result, 'INVALID_TARGET');
                if (link.target.id === p.passage_id) return ack(result, false, { server_revision: link.revision });
                if (!records.has(p.passage_id)) return refuse(404, result, 'TARGET_NOT_FOUND');
                if (corrections.get(p.passage_id) !== link.target.id) return refuse(400, result, 'NOT_A_CORRECTION');
                const after = Object.assign({}, link, { target: { type: 'passage', id: p.passage_id } });
                if (project.links.some(other => other !== link && sameLink(other, after))) {
                    return refuse(409, result, 'DUPLICATE_LINK');
                }
                link.target = after.target;
                link.revision += 1;
                return ack(result, true, { server_revision: link.revision });
            }
            case 'DELETE_PROJECT_LINK': {
                const result = { link_id: id, project_id: p.project_id };
                const link = project && project.links.find(row => row.id === id);
                if (!link) return ack(result, false);
                if (op.base_revision !== null && link.revision !== op.base_revision) {
                    return ack(result, false, { link_kept: true });
                }
                project.links = project.links.filter(link => link.id !== id);
                return ack(result, true);
            }
            default:
                return [400, { code: 'INVALID_ENVELOPE' }];
        }
    }

    function receive(op) {
        const key = JSON.stringify(ENVELOPE.map(name => op[name]));
        const held = ledger.get(op.op_id);
        if (held) return held.key === key ? clone(held.answer) : [409, { code: 'OP_ID_REUSE' }];
        const target = op.operation === 'CREATE_PROJECT_LINK' ? op.payload.target : null;
        if (target && target.type === 'work' && merged.has(target.id)) {
            // Terminal whatever the operation waits for.
            const answer = refuse(409, { link_id: op.entity_id, project_id: op.payload.project_id }, 'WORK_MERGED',
                { work_id: target.id, target_work_id: merged.get(target.id) });
            ledger.set(op.op_id, { key, answer: clone(answer) });
            return answer;
        }
        for (const dep of op.depends_on || []) {
            const prerequisite = ledger.get(dep);
            if (!prerequisite || prerequisite.answer[1].code !== 'ACKNOWLEDGED') {
                return [400, { code: 'UNSATISFIED_DEPENDENCY' }];
            }
        }
        applied.set(op.op_id, (applied.get(op.op_id) || 0) + 1);
        const answer = apply(op);
        ledger.set(op.op_id, { key, answer: clone(answer) });
        return answer;
    }

    /* What GET /api/projects/<id> answers, without the timestamps. */
    function detail(id) {
        const project = projects.get(id);
        if (!project) return null;
        const out = clone(project);
        out.questions = ordered(out.questions);
        return out;
    }

    /* A record deleted elsewhere: its links go with it. */
    function deleteRecord(id) {
        records.delete(id);
        projects.forEach(function (project) {
            project.links = project.links.filter(link => link.target.id !== id);
        });
    }

    /* A Work merge: each link moves onto the Work kept, or joins the equal link that Work has. */
    function mergeWork(source, target) {
        records.delete(source);
        merged.set(source, target);
        projects.forEach(function (project) {
            for (const link of project.links.filter(held => held.target.id === source)) {
                const twin = project.links.find(other => other !== link &&
                    sameLink(other, Object.assign({}, link, { target: { type: 'work', id: target } })));
                if (!twin) {
                    link.target = { type: 'work', id: target };
                    link.revision += 1;
                    continue;
                }
                if (link.note && link.note !== twin.note) {
                    twin.note = twin.note ? twin.note + '\n\n---\n\n' + link.note : link.note;
                    twin.revision += 1;
                }
                project.links = project.links.filter(held => held !== link);
            }
        });
    }

    return { projects, receive, apply, detail, applied, ledger, records, corrections, deleteRecord, mergeWork,
        /* A copy another sequence of operations can run on. */
        fork() {
            const copy = createServer(records, merged, corrections);
            projects.forEach((project, id) => copy.projects.set(id, clone(project)));
            return copy;
        } };
}

/* ---- the device ---- */

const comparable = detail => {
    if (!detail) return null;
    const strip = ({ created_at, updated_at, ...rest }) => rest;
    const out = strip(detail);
    out.questions = detail.questions.map(strip).sort((a, b) => a.order_index - b.order_index || (a.id < b.id ? -1 : 1));
    out.links = detail.links.map(link => Object.assign(strip(link),
        { target: { type: link.target.type, id: link.target.id } })).sort((a, b) => (a.id < b.id ? -1 : 1));
    return out;
};

function createDevice(server, seed) {
    const idb = createFakeIndexedDBFactory();
    let made = 0;
    const uuid = () => '00000000-0000-4000-8000-' + (seed * 100000 + (made += 1)).toString(16).padStart(12, '0');
    const cache = new Map();
    const reads = new Map();
    const sent = new Map();
    let lose = 0;
    let clock = Date.parse('2026-12-07T12:00:00Z') + seed * 1000;
    const now = () => clock;
    let store = null;
    let runtime = null;

    async function respond(_path, init) {
        const op = JSON.parse(init.body);
        const envelope = JSON.stringify(op);
        if (sent.has(op.op_id)) {
            assert.equal(envelope, sent.get(op.op_id), 'an op_id sent again carries the same envelope');
        }
        sent.set(op.op_id, envelope);
        const [status, body] = server.receive(op);
        assert((server.applied.get(op.op_id) || 0) <= 1, 'the server applies an operation at most once');
        if (lose > 0) {
            lose -= 1;
            throw new Error('response lost');
        }
        return { status, ok: status >= 200 && status < 300, json: async () => clone(body) };
    }

    function open() {
        store = createPrksLocalStore({ dbName: 'prks-local-v2:projects', indexedDB: idb, uuid, now });
        runtime = globalThis.createPrksSyncRuntime({
            store, now, online: () => true, request: respond,
            handlers: Object.fromEntries([
                ['CREATE_PROJECT', 'prksProjectCreateSyncHandler'], ['SET_PROJECT_FIELDS', 'prksProjectSyncHandler'],
                ['DELETE_PROJECT', 'prksProjectSyncHandler'],
                ['CREATE_PROJECT_QUESTION', 'prksProjectCreateSyncHandler'],
                ['SET_PROJECT_QUESTION_FIELDS', 'prksProjectSyncHandler'],
                ['MOVE_PROJECT_QUESTION', 'prksProjectSyncHandler'], ['DELETE_PROJECT_QUESTION', 'prksProjectSyncHandler'],
                ['CREATE_PROJECT_LINK', 'prksProjectCreateSyncHandler'], ['SET_PROJECT_LINK_FIELDS', 'prksProjectSyncHandler'],
                ['DELETE_PROJECT_LINK', 'prksProjectSyncHandler'], ['MOVE_PROJECT_LINK', 'prksProjectMoveSyncHandler'],
            ].map(([operation, name]) => [operation, globalThis[name]])),
        });
        globalThis.prksSync = runtime;
    }
    /* The offline cache as offline-runtime.js keeps it for a Project: each copy
     * knows where its read sits in the operation order. */
    function bind() {
        globalThis.prksOfflineReconcileProjectOperation = async (data, op) => {
            const order = store.operationOrder(op);
            const step = (key, plan) => {
                const held = cache.has(key) ? clone(cache.get(key)) : null;
                const out = plan(held, held !== null && core.readBefore(reads.get(key), order));
                if (out.action === 'drop' || (out.action === 'write' && out.value === null)) {
                    cache.delete(key);
                    reads.delete(key);
                } else if (out.action === 'write') {
                    cache.set(key, clone(out.value));
                    if (held === null) reads.set(key, order);
                }
                return out;
            };
            const id = state.prksProjectIdOfOperation(op);
            const detail = step('project:' + id,
                (held, first) => state.prksPlanProjectAcknowledgement(held, op, data, first));
            step('project-index:all',
                (held, first) => state.prksPlanProjectIndexAcknowledgement(held, op, data, first, detail));
            if (device.whileSettling) await device.whileSettling(op);
            return true;
        };
        globalThis.prksRequest = async path => ({
            status: server.detail(decodeURIComponent(path.slice('/api/projects/'.length))) ? 200 : 404,
        });
        globalThis.prksSync = runtime;
    }
    open();

    const device = {
        get store() { return store; },
        cache,
        /* A page load: the queue is durable, the runtime is new. */
        reload() { runtime.stop(); open(); bind(); },
        loseResponses(count) { lose = count; },
        subscribe(listener) { return runtime.subscribe(listener); },
        async drain() {
            bind();
            /* Each pass is past the longest retry delay. */
            for (let i = 0; i < 6; i += 1) {
                clock += 120000;
                await runtime.wake();
            }
        },
        async operations() { bind(); return globalThis.prksProjectOperations(); },
        /* A page read: the server's answer replaces the cached copy. */
        async read(id) {
            const detail = server.detail(id);
            await device.hold('project:' + id, detail || null);
            if (!detail) await store.noteProjectReadAbsent(id);
        },
        async hold(key, value) {
            if (value === null) cache.delete(key);
            else cache.set(key, clone(value));
            reads.set(key, await store.readWatermark());
        },
        cached(id) { return cache.has('project:' + id) ? clone(cache.get('project:' + id)) : null; },
        async shown(id) {
            return state.prksEffectiveProjectDetail(device.cached(id), id, await device.operations());
        },
    };
    bind();
    return device;
}

/* The server's copy with the device's queue applied in order. */
async function expected(server, device, id) {
    const fork = server.fork();
    const pending = (await device.operations()).filter(op => op.status !== 'acknowledged' && op.status !== 'conflict');
    pending.sort((a, b) => a.sequence - b.sequence).forEach(op => fork.apply(op));
    return fork.detail(id);
}

// An overlay keeps the acknowledged revisions, and the server can hold an edit whose answer was lost.
const content = detail => {
    if (!detail) return null;
    const strip = ({ revision, ...rest }) => rest;
    return Object.assign(strip(detail), { questions: detail.questions.map(strip), links: detail.links.map(strip) });
};

async function agrees(server, device, id, why) {
    assert.deepEqual(content(comparable(await device.shown(id))),
        content(comparable(await expected(server, device, id))), why);
}

const RECORDS = new Set(['W-00000001', 'W-00000002', 'W-00000003', 'P-1', 'C-1']);
const typeOf = id => ({ W: 'work', P: 'person', C: 'concept' })[id[0]];

/* ---- named cases ---- */

async function offlineWorkSurvivesAReloadAndSyncsInOrder() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 1);
    const project = await device.store.createProject({ title: '  Late   style ' });
    assert.match(project.entity_id, /^RP-[0-9A-F]{32}$/);
    assert.equal(project.payload.title, 'Late style', 'a title is stored as words');
    const id = project.entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'What is late style?' });
    const sub = await device.store.createProjectQuestion(id,
        { statement: 'In the quartets?', parent_question_id: question.entity_id });
    const link = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, question_id: sub.entity_id, role: 'supports' }, { label: 'Beethoven' });
    const edit = await device.store.saveProjectRecord('question', id, question.entity_id, { notes: 'Start here.' }, 0);
    await device.store.moveProjectQuestion(id, sub.entity_id, null, null);
    assert.deepEqual(question.depends_on, [project.op_id]);
    assert.deepEqual(sub.depends_on.slice().sort(), [project.op_id, question.op_id].sort());
    assert.deepEqual(link.depends_on.slice().sort(), [project.op_id, sub.op_id].sort());
    assert.deepEqual(edit.depends_on.slice().sort(), [project.op_id, question.op_id].sort());

    const before = comparable(await device.shown(id));
    assert.equal(before.questions.length, 2);
    assert.equal(before.links[0].question_id, sub.entity_id);
    device.reload();
    assert.deepEqual(comparable(await device.shown(id)), before, 'the queue outlives the page');
    assert.equal(server.projects.size, 0, 'nothing was sent yet');

    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(comparable(device.cached(id)), comparable(server.detail(id)),
        'acknowledgements leave the cached Project equal to the server');
    assert.equal(server.detail(id).questions.find(q => q.id === question.entity_id).notes, 'Start here.');
    const index = device.cache.get('project-index:all');
    assert.equal(index, undefined, 'an index this device never read is not invented');
}

async function aLostResponseReplaysAndAppliesOnce() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 2);
    const project = await device.store.createProject({ title: 'Kafka' });
    const id = project.entity_id;
    await device.drain();
    await device.read(id);
    await device.store.saveProjectRecord('project', id, id, { purpose: 'The law' }, 0);
    await device.store.createProjectQuestion(id, { statement: 'Before the law?' });
    device.loseResponses(2);
    await device.drain();
    assert.equal(server.detail(id).purpose, 'The law', 'the server applied the edit whose answer was lost');
    await agrees(server, device, id, 'a replayed operation shows once');
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.equal(server.detail(id).revision, 1);
    assert.equal(server.detail(id).questions.length, 1);
    assert.deepEqual(comparable(device.cached(id)), comparable(server.detail(id)));
}

async function aSecondSaveJoinsAnUnsentOneAndWaitsForASentOne() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 3);
    const id = (await device.store.createProject({ title: 'Adorno' })).entity_id;
    await device.drain();
    await device.read(id);
    const first = await device.store.saveProjectRecord('project', id, id, { title: 'Adorno, late' }, 0);
    const second = await device.store.saveProjectRecord('project', id, id, { purpose: 'Essays' }, 0);
    assert.equal(second.op_id, first.op_id, 'one unsent Save takes the next one');
    assert.deepEqual(second.payload.fields, { title: 'Adorno, late', purpose: 'Essays' });
    await device.store.claimOperation(first.op_id);
    await assert.rejects(device.store.saveProjectRecord('project', id, id, { scope: 'x' }, 0),
        error => error.prksLocalStoreCode === 'scope_busy', 'a sent Save is never rewritten');
}

async function deletingWhatWasNeverSentLeavesNothing() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 4);
    const id = (await device.store.createProject({ title: 'Typed by accident' })).entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'Why?' });
    await device.store.createProjectLink(id, { target: { type: 'work', id: 'W-00000001' }, question_id: question.entity_id,
        role: 'answer' }, {});
    assert.equal(await device.store.deleteProjectRecord('question', id, question.entity_id, 'Why?'), null);
    assert.deepEqual((await device.operations()).map(op => op.operation), ['CREATE_PROJECT'],
        'the question and the link under it are cancelled');
    assert.equal(await device.store.deleteProjectRecord('project', id, id, 'Typed by accident'), null);
    assert.deepEqual(await device.operations(), []);
    await assert.rejects(device.store.createProject({ title: '   ' }), /needs a title/);
    for (const field of ['toString', 'unknown']) {
        await assert.rejects(device.store.saveProjectRecord('project', 'RP-1', 'RP-1', { [field]: 'x' }, 0),
            error => error.prksLocalStoreCode === 'unknown_field', field + ' is not an editable field');
    }
}

async function anEditOfAFieldChangedElsewhereIsRefusedAndReapplied() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 5);
    const other = createDevice(server, 6);
    const id = (await device.store.createProject({ title: 'Benjamin' })).entity_id;
    await device.drain();
    await device.read(id);
    await other.read(id);
    await other.store.saveProjectRecord('project', id, id, { title: 'Benjamin, Arcades', purpose: 'Theirs' }, 0);
    await other.drain();
    await device.store.saveProjectRecord('project', id, id, { title: 'Benjamin, Passagen', scope: 'Mine' }, 0);
    await device.drain();
    const [refused] = await device.operations();
    assert.equal(refused.status, 'conflict');
    assert.deepEqual(refused.server_result, { code: 'REVISION_CONFLICT', current_revision: 1, changed_fields: 'scope,title' });
    assert.equal(refused.payload.fields.title, 'Benjamin, Passagen', 'the refusal keeps what was typed');
    assert.equal((await device.shown(id)).title, 'Benjamin', 'a refused edit is no part of what the page shows');

    await device.store.resolveConflict(refused.op_id, true);
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.equal(server.detail(id).title, 'Benjamin, Passagen');
    assert.equal(server.detail(id).purpose, 'Theirs', 'a field this device did not change keeps the other value');

    // An edit of other fields than the ones changed elsewhere applies on the old base.
    await other.read(id);
    await other.store.saveProjectRecord('project', id, id, { purpose: 'Theirs again' }, 2);
    await other.drain();
    await device.read(id);
    await other.store.saveProjectRecord('project', id, id, { state: 'paused' }, 3);
    await other.drain();
    await device.store.saveProjectRecord('project', id, id, { state: 'paused' }, 3);
    await device.drain();
    assert.deepEqual(await device.operations(), [], 'an edit the server already holds acknowledges');
}

async function aRefusedCreationKeepsEveryIntentThatWaitedForIt() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 7);
    const other = createDevice(server, 8);
    const id = (await device.store.createProject({ title: 'Doomed' })).entity_id;
    await device.drain();
    await device.read(id);
    await other.read(id);
    await other.store.deleteProjectRecord('project', id, id, 'Doomed');
    await other.drain();
    const question = await device.store.createProjectQuestion(id, { statement: 'Still here?' });
    await device.store.createProjectLink(id, { target: { type: 'work', id: 'W-00000002' }, question_id: question.entity_id,
        role: 'supports' }, { label: 'A Work' });
    await device.store.saveProjectRecord('project', id, id, { purpose: 'Late edit' }, 0);
    await device.drain();
    const rows = await device.operations();
    assert.deepEqual(rows.map(op => [op.operation, op.status, op.server_result.code]), [
        ['CREATE_PROJECT_QUESTION', 'conflict', 'PROJECT_NOT_FOUND'],
        ['CREATE_PROJECT_LINK', 'conflict', 'DEPENDENCY_FAILED'],
        ['SET_PROJECT_FIELDS', 'conflict', 'ENTITY_NOT_FOUND'],
    ]);
    assert.equal(rows[0].payload.statement, 'Still here?');
    // A refusal makes the page read the Project again.
    await device.read(id);
    assert.equal(await device.shown(id), null);
    for (const op of rows) {
        if ((await device.operations()).some(row => row.op_id === op.op_id)) {
            await device.store.resolveConflict(op.op_id, false);
        }
    }
    assert.deepEqual(await device.operations(), []);
}

async function concurrentMovesOfDifferentQuestionsBothApply() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 9);
    const other = createDevice(server, 10);
    const id = (await device.store.createProject({ title: 'Order' })).entity_id;
    const ids = [];
    for (const statement of ['a', 'b', 'c', 'd']) {
        ids.push((await device.store.createProjectQuestion(id, { statement })).entity_id);
    }
    await device.drain();
    await device.read(id);
    await other.read(id);
    await other.store.moveProjectQuestion(id, ids[3], null, 'question');
    await other.drain();
    await device.store.moveProjectQuestion(id, ids[0], ids[1], 'question');
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).questions.map(q => q.statement), ['d', 'b', 'a', 'c']);
    assert.equal(device.cached(id), null, 'no copy holds an order the server never stored');

    // A move after a question another device deleted is refused and keeps its intent.
    await other.store.deleteProjectRecord('question', id, ids[2], 'c');
    await other.drain();
    await device.store.moveProjectQuestion(id, ids[1], ids[2], 'question');
    await device.drain();
    const [refused] = await device.operations();
    assert.equal(refused.server_result.code, 'ORDER_CHANGED');
    await device.store.resolveConflict(refused.op_id, false);
}

async function aDeleteWinsOverEditsQueuedBeforeIt() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 11);
    const id = (await device.store.createProject({ title: 'Cascade' })).entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'Parent' });
    const child = await device.store.createProjectQuestion(id, { statement: 'Child', parent_question_id: question.entity_id });
    await device.drain();
    await device.read(id);
    await device.store.saveProjectRecord('question', id, child.entity_id, { notes: 'Soon gone' }, 0);
    await device.store.createProjectLink(id, { target: { type: 'question', id: child.entity_id }, role: 'related' }, {});
    await device.store.deleteProjectRecord('question', id, question.entity_id, 'Parent');
    await assert.rejects(device.store.createProjectQuestion(id, { statement: 'x', parent_question_id: question.entity_id }),
        error => error.prksLocalStoreCode === 'entity_deleted');
    const shown = await device.shown(id);
    assert.deepEqual(shown.questions, []);
    assert.deepEqual(shown.links, [], 'a link to a deleted question goes with it');
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).questions, []);
    assert.equal(device.cached(id), null, 'a copy cannot prove what the server deleted under the question');
}

async function aTwinLinkKeepsTheStoredOne() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 12);
    const other = createDevice(server, 13);
    const id = (await device.store.createProject({ title: 'Twins' })).entity_id;
    await device.drain();
    await device.read(id);
    await other.read(id);
    const link = { target: { type: 'work', id: 'W-00000001' }, role: 'related' };
    const theirs = await other.store.createProjectLink(id, link, {});
    await other.drain();
    const mine = await device.store.createProjectLink(id, link, { label: 'Beethoven' });
    assert.equal((await device.store.createProjectLink(id, link, {})).op_id, mine.op_id, 'one pending link per identity');
    const edit = await device.store.saveProjectRecord('link', id, mine.entity_id, { note: 'Mine' }, 0);
    assert.equal(edit.entity_id, mine.entity_id);
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.equal(device.cached(id), null, 'a copy read after their link was made cannot take the acknowledgement');
    assert.deepEqual(server.detail(id).links.map(held => [held.id, held.note]), [[theirs.entity_id, 'Mine']],
        'an edit that waited for the creation reaches the link the server kept');

    await device.read(id);
    const again = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000002' }, role: 'related' }, {});
    await other.store.createProjectLink(id, { target: { type: 'work', id: 'W-00000002' }, role: 'related' }, {});
    await other.drain();
    await device.store.claimOperation(again.op_id);
    await device.store.deleteProjectRecord('link', id, again.entity_id, 'Second');
    device.reload();
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).links.map(held => held.id), [theirs.entity_id],
        'a delete that waited for the creation removes the link the server kept');
}

async function theUndoOfALinkLeavesOneThatChangedSince() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 47);
    const id = (await device.store.createProject({ title: 'Undo' })).entity_id;
    const link = (await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, role: 'related' }, {})).entity_id;
    await device.drain();
    await device.read(id);
    const other = createDevice(server, 48);
    await other.read(id);
    await device.store.deleteProjectRecord('link', id, link, 'Beethoven', 0);
    await other.store.saveProjectRecord('link', id, link, { note: 'Chapter 2' }, 0);
    await other.drain();
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).links.map(held => held.note), ['Chapter 2']);
    assert.equal(device.cached(id), null, 'the copy without the note is read again');
}

async function aLinkAddedAgainAfterAQueuedDeletionIsCreatedAgain() {
    for (const lost of [true, false]) {
        const server = createServer(RECORDS);
        const device = createDevice(server, lost ? 18 : 19);
        const id = (await device.store.createProject({ title: 'Again' })).entity_id;
        await device.drain();
        await device.read(id);
        const link = { target: { type: 'work', id: 'W-00000001' }, role: 'related' };
        const first = await device.store.createProjectLink(id, link, {});
        if (lost) {
            device.loseResponses(1);
            await device.drain();
        } else {
            await device.store.claimOperation(first.op_id);
        }
        const removal = await device.store.deleteProjectRecord('link', id, first.entity_id, 'Beethoven');
        assert.equal(removal.operation, 'DELETE_PROJECT_LINK', 'a creation that was sent cannot be cancelled');
        const second = await device.store.createProjectLink(id, link, {});
        assert.notEqual(second.op_id, first.op_id, 'the link added after its deletion is a creation of its own');
        assert.equal((await device.store.createProjectLink(id, link, {})).op_id, second.op_id,
            'one pending link per identity');
        device.reload();
        await device.drain();
        assert.deepEqual(await device.operations(), []);
        assert.deepEqual(server.detail(id).links.map(held => held.id), [second.entity_id],
            'the server holds the link that was added last');
    }
}

/* Another device deleted the question first: the answer says nothing changed. */
async function aQuestionDeletedElsewhereFirstLeavesNoCountedList() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 22);
    const other = createDevice(server, 23);
    const id = (await device.store.createProject({ title: 'Counted' })).entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'Gone?' });
    await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, question_id: question.entity_id, role: 'answer' }, {});
    await device.drain();
    await device.read(id);
    await device.hold('project-index:all', [state.prksProjectSummaryOf(server.detail(id))]);
    await other.read(id);
    await other.store.deleteProjectRecord('question', id, question.entity_id, 'Gone?');
    await other.drain();
    await device.store.deleteProjectRecord('question', id, question.entity_id, 'Gone?');
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.equal(device.cached(id), null);
    assert.equal(device.cache.has('project-index:all'), false, 'the list does not keep counts the server no longer has');
}

async function aLinkEditedAwayLeavesItsFirstIdentityFree() {
    for (const change of [{ locator: 'p. 5' }, { role: 'supports' }]) {
        const server = createServer(RECORDS);
        const device = createDevice(server, 21);
        const id = (await device.store.createProject({ title: 'Twice' })).entity_id;
        const question = await device.store.createProjectQuestion(id, { statement: 'Where?' });
        await device.drain();
        await device.read(id);
        const link = { target: { type: 'work', id: 'W-00000001' }, question_id: question.entity_id, role: 'related' };
        const first = await device.store.createProjectLink(id, link, {});
        await device.store.saveProjectRecord('link', id, first.entity_id, change, 0);
        const second = await device.store.createProjectLink(id, link, {});
        assert.notEqual(second.op_id, first.op_id, 'the edited link no longer has the identity asked for');
        const edited = await device.store.createProjectLink(id, Object.assign({}, link, change), {});
        assert.equal(edited.op_id, first.op_id, 'the edited link answers for the identity it has now');
        await device.drain();
        assert.deepEqual(await device.operations(), []);
        const key = held => [held.role, held.locator].join('|');
        assert.deepEqual(server.detail(id).links.map(key).sort(),
            [key(Object.assign({ role: 'related', locator: '' }, change)), 'related|'].sort(),
            'the server holds both links');
    }
}

/* Another writer moved a subquestion out before the queued deletion ran.
 * The answer names only the deleted question, so no copy can show what the
 * server removed with it. */
async function aDeletedQuestionLeavesNoGuessedCopy() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 20);
    const id = (await device.store.createProject({ title: 'Moved out' })).entity_id;
    const parent = await device.store.createProjectQuestion(id, { statement: 'Parent?' });
    const child = await device.store.createProjectQuestion(id,
        { statement: 'Child?', parent_question_id: parent.entity_id });
    await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, question_id: child.entity_id, role: 'answer' }, {});
    await device.drain();
    await device.read(id);
    await device.hold('project-index:all', [state.prksProjectSummaryOf(server.detail(id))]);
    const [status] = server.receive({ op_id: 'moved-elsewhere', operation: 'SET_PROJECT_QUESTION_FIELDS',
        entity_type: 'project-question', entity_id: child.entity_id, base_revision: 0,
        payload: { project_id: id, fields: { parent_question_id: null } } });
    assert.equal(status, 200);
    await device.store.deleteProjectRecord('question', id, parent.entity_id, 'Parent?');
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).questions.map(q => q.id), [child.entity_id], 'the server kept the moved question');
    assert.equal(server.detail(id).links.length, 1);
    assert.equal(device.cached(id), null, 'the copy is read again, not given a guessed deletion');
    assert.equal(device.cache.has('project-index:all'), false, 'the list is read again, not given guessed counts');
}

/* The server applied the creation, its answer was lost, and the Project was
 * deleted in another place. A read then found no Project: the late answer
 * puts no copy back. */
async function aCreationAnsweredAfterTheProjectWentLeavesNoCopy() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 18);
    const other = createDevice(server, 19);
    await device.hold('project-index:all', []);
    const id = (await device.store.createProject({ title: 'Short-lived' })).entity_id;
    device.loseResponses(6);
    await device.drain();
    assert.equal(server.detail(id).title, 'Short-lived', 'the server applied the creation');
    await other.read(id);
    await other.store.deleteProjectRecord('project', id, id, 'Short-lived');
    await other.drain();
    await device.read(id);
    device.loseResponses(0);
    const answers = [];
    const stop = device.subscribe(event => { if (event && event.acknowledged) answers.push(event); });
    await device.drain();
    stop();
    assert.deepEqual(await device.operations(), []);
    assert.equal(device.cached(id), null, 'the late answer does not cache the deleted Project');
    /* An open page plans with the operation and the answer the runtime emits. */
    assert.equal(answers.length, 1);
    const live = state.prksPlanProjectAcknowledgement(null, answers[0].op, answers[0].acknowledged, false);
    assert.equal(live.value, null, 'an open page does not show the deleted Project');
    assert.deepEqual(state.prksPlanProjectIndexAcknowledgement([], answers[0].op, answers[0].acknowledged, false, live),
        { action: 'drop', value: [] }, 'an open list gains no row for it');
    assert.equal(device.cache.has('project-index:all'), false, 'the list is read again, not given the deleted Project');

    /* The same read can come before the server applies the creation: the server then holds the Project. */
    const early = createDevice(server, 21);
    const there = (await early.store.createProject({ title: 'Read early' })).entity_id;
    await early.read(there);
    await early.drain();
    assert.equal(early.cached(there).title, 'Read early', 'a creation whose Project the server holds caches it');

    const kept = createDevice(server, 20);
    const made = (await kept.store.createProject({ title: 'Stays' })).entity_id;
    await kept.drain();
    assert.equal(kept.cached(made).title, 'Stays', 'a creation with no such read caches its Project');
}

/* The store adopted the server's id, and the creation is not settled yet:
 * an edit or a delete queued now names the link the server kept. */
async function aLinkChangedWhileItsCreationSettlesNamesTheStoredOne() {
    for (const change of ['edit', 'delete']) {
        const server = createServer(RECORDS);
        const device = createDevice(server, change === 'edit' ? 14 : 16);
        const other = createDevice(server, change === 'edit' ? 15 : 17);
        const id = (await device.store.createProject({ title: 'Twins' })).entity_id;
        await device.drain();
        await device.read(id);
        await other.read(id);
        const link = { target: { type: 'work', id: 'W-00000001' }, role: 'related' };
        const theirs = await other.store.createProjectLink(id, link, {});
        await other.drain();
        const mine = await device.store.createProjectLink(id, link, {});
        let queued = null;
        device.whileSettling = async function (op) {
            if (op.op_id !== mine.op_id || queued) return;
            const shown = (await device.operations()).find(row => row.op_id === mine.op_id);
            assert.equal(shown.stored_link_id, theirs.entity_id, 'the waiting creation names the link the server kept');
            queued = change === 'edit'
                ? await device.store.saveProjectRecord('link', id, mine.entity_id, { note: 'Late' }, 0)
                : await device.store.deleteProjectRecord('link', id, mine.entity_id, 'Late');
        };
        await device.drain();
        device.whileSettling = null;
        assert.equal(queued.entity_id, theirs.entity_id, 'the ' + change + ' names the stored link');
        assert.deepEqual(await device.operations(), []);
        assert.deepEqual(server.detail(id).links.map(held => [held.id, held.note]),
            change === 'edit' ? [[theirs.entity_id, 'Late']] : [], 'the ' + change + ' reaches the stored link');
    }
}

/* A copy already past an acknowledgement keeps what it holds. */
function aLateAcknowledgementLeavesNewerRecordsAlone() {
    const stamp = '2026-12-07 12:00:00';
    const held = { id: 'RP-1', title: 'Newer', purpose: '', description: '', scope: '', color: '', symbol: '', state: 'active', revision: 2,
        created_at: stamp, updated_at: stamp,
        questions: [{ id: 'RQ-1', parent_question_id: null, kind: 'question', statement: 'Newer?', notes: '',
            state: 'open', resolution: '', order_index: 0, revision: 3, created_at: stamp, updated_at: stamp }],
        links: [{ id: 'RL-1', question_id: null, role: 'related', target: { type: 'work', id: 'W-00000001' }, locator: '',
            note: 'Newer', revision: 1, created_at: stamp, updated_at: stamp }] };
    const edit = (operation, type, id, fields) => ({ operation, entity_type: type, entity_id: id,
        payload: type === 'project' ? { fields } : { project_id: 'RP-1', fields } });
    const late = [
        [edit('SET_PROJECT_FIELDS', 'project', 'RP-1', { title: 'Older' }), 1],
        [edit('SET_PROJECT_QUESTION_FIELDS', 'project-question', 'RQ-1', { statement: 'Older?' }), 2],
        [edit('SET_PROJECT_LINK_FIELDS', 'project-link', 'RL-1', { note: 'Older' }), 0],
    ];
    late.forEach(function ([op, revision]) {
        const plan = state.prksPlanProjectAcknowledgement(held, op,
            { code: 'ACKNOWLEDGED', changed: true, server_revision: revision }, true);
        assert.equal(plan.action, 'keep', op.operation + ' older than the held record');
        assert.equal(plan.value, held);
    });
    const current = state.prksPlanProjectAcknowledgement(held, late[0][0],
        { code: 'ACKNOWLEDGED', changed: true, server_revision: 3 }, false);
    assert.deepEqual([current.action, current.value.title, current.value.revision], ['write', 'Older', 3],
        'a newer acknowledgement applies whenever the copy was read');

    const rows = [state.prksProjectSummaryOf(held)];
    assert.equal(state.prksPlanProjectIndexAcknowledgement(rows, late[0][0],
        { code: 'ACKNOWLEDGED', changed: true, server_revision: 1 }, true, null).action, 'keep',
    'a list row keeps a newer title');

    const create = { operation: 'CREATE_PROJECT_QUESTION', entity_type: 'project-question', entity_id: 'RQ-2',
        created_at: '2026-12-07T12:00:00Z', payload: { project_id: 'RP-1', parent_question_id: null, kind: 'question',
            statement: 'Added?', notes: '', state: 'open', resolution: '' } };
    const answer = { code: 'ACKNOWLEDGED', changed: true };
    const unproven = state.prksPlanProjectAcknowledgement(held, create, answer, false);
    assert.equal(unproven.action, 'drop', 'a copy read after the creation may have seen the question deleted');
    assert.equal(unproven.value.questions.length, 2, 'a live page still shows the question until it reads again');
    const proven = state.prksPlanProjectAcknowledgement(held, create, answer, true);
    assert.equal(proven.action, 'write');
    assert.equal(state.prksPlanProjectAcknowledgement(proven.value, create, answer, false).action, 'keep');
    const counted = state.prksPlanProjectIndexAcknowledgement(rows, create, answer, true, proven);
    assert.deepEqual([counted.action, counted.value[0].question_count], ['write', 2]);
    assert.equal(state.prksPlanProjectIndexAcknowledgement(rows, create, answer, false, proven).action, 'drop');
    assert.equal(state.prksPlanProjectIndexAcknowledgement(rows, create, answer, true, unproven).action, 'drop',
        'counts move only by a change the cached Project took');

    const move = { operation: 'MOVE_PROJECT_QUESTION', entity_type: 'project-question', entity_id: 'RQ-2',
        payload: { project_id: 'RP-1', after_question_id: null, kind: 'question' } };
    assert.equal(state.prksPlanProjectAcknowledgement(proven.value, move, answer, false).action, 'drop');
    const placed = state.prksPlanProjectAcknowledgement(proven.value, move, answer, true);
    assert.equal(placed.action, 'drop', 'the answer carries no order, so no copy stores one');
    assert.deepEqual(placed.value.questions.slice().sort((a, b) => a.order_index - b.order_index).map(q => q.id),
        ['RQ-2', 'RQ-1'], 'a live page still shows the move until it reads again');
    assert.equal(state.prksPlanProjectAcknowledgement(placed.value, move, answer, false).action, 'keep',
        'a copy that already shows the order is left as it is');
}

async function theListFollowsAcknowledgements() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 14);
    const id = (await device.store.createProject({ title: 'beta' })).entity_id;
    await device.drain();
    await device.hold('project-index:all', [state.prksProjectSummaryOf(server.detail(id))]);
    const second = (await device.store.createProject({ title: 'Alpha' })).entity_id;
    await device.store.createProjectQuestion(id, { statement: 'One?' });
    const rows = state.prksEffectiveProjects(device.cache.get('project-index:all'), await device.operations());
    assert.deepEqual(rows.map(row => [row.title, row.question_count]), [['Alpha', 0], ['beta', 0]],
        'counts of an acknowledged Project stay the server\'s until its changes are acknowledged');
    await device.drain();
    assert.deepEqual(device.cache.get('project-index:all').map(row => [row.title, row.question_count, row.open_question_count]),
        [['Alpha', 0, 0], ['beta', 1, 1]]);
    await device.store.deleteProjectRecord('project', second, second, 'Alpha');
    assert.deepEqual(state.prksEffectiveProjects(device.cache.get('project-index:all'), await device.operations())
        .map(row => row.title), ['beta']);
    await device.drain();
    assert.deepEqual(device.cache.get('project-index:all').map(row => row.title), ['beta']);
    assert.equal(device.cached(second), null);
}

async function referencesShowPendingLinks() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 15);
    const id = (await device.store.createProject({ title: 'Refs' })).entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'Cited?' });
    const link = await device.store.createProjectLink(id, { target: { type: 'work', id: 'W-00000001' },
        question_id: question.entity_id, role: 'supports' }, {});
    const known = { get: async () => null };
    const shown = await device.shown(id);
    known.get = projectId => (projectId === id ? shown : null);
    const rows = state.prksEffectiveProjectReferences([], { type: 'work', id: 'W-00000001' }, await device.operations(), known);
    assert.deepEqual(rows, [{ link_id: link.entity_id, role: 'supports', question_id: question.entity_id,
        question_statement: 'Cited?', question_kind: 'question', project_id: id, project_title: 'Refs',
        project_state: 'active' }]);
    assert.deepEqual(state.prksEffectiveProjectReferences([], { type: 'work', id: 'W-00000002' },
        await device.operations(), known), []);
    const reworded = { operation: 'SET_PROJECT_QUESTION_FIELDS', entity_type: 'project-question',
        entity_id: question.entity_id, status: 'pending', sequence: 99,
        payload: { project_id: id, fields: { statement: 'Quoted?', kind: 'open_problem' } } };
    assert.deepEqual(state.prksEffectiveProjectReferences(rows, { type: 'work', id: 'W-00000001' }, [reworded], known)
        .map(row => [row.question_statement, row.question_kind]), [['Quoted?', 'open_problem']],
    'a pending edit of the question shows on the record page');
    /* Deleting a question deletes the links under its subquestions. */
    const tree = { get: projectId => (projectId === id ? { title: 'Refs', state: 'active', questions: [
        { id: 'RQ-top', parent_question_id: null }, { id: question.entity_id, parent_question_id: 'RQ-top' }] } : null) };
    const felled = { operation: 'DELETE_PROJECT_QUESTION', entity_type: 'project-question', entity_id: 'RQ-top',
        status: 'pending', sequence: 99, payload: { project_id: id } };
    assert.deepEqual(state.prksEffectiveProjectReferences(rows, { type: 'work', id: 'W-1' }, [felled], tree), []);
    /* A creation that adopted the server's link shows under that id, once. */
    const canonical = [{ ...rows[0], link_id: 'RL-kept' }];
    const adopted = { operation: 'CREATE_PROJECT_LINK', entity_type: 'project-link', entity_id: 'RL-local',
        stored_link_id: 'RL-kept', status: 'syncing', sequence: 98,
        payload: { project_id: id, target: { type: 'work', id: 'W-1' }, role: 'supports' } };
    assert.deepEqual(state.prksEffectiveProjectReferences(canonical, { type: 'work', id: 'W-1' }, [adopted], known),
        canonical);
    assert.deepEqual(state.prksEffectiveProjectReferences([], { type: 'work', id: 'W-1' }, [adopted], known)
        .map(row => row.link_id), ['RL-kept']);
    const removed = { operation: 'DELETE_PROJECT_LINK', entity_type: 'project-link', entity_id: 'RL-kept',
        status: 'pending', sequence: 99, payload: { project_id: id } };
    assert.deepEqual(state.prksEffectiveProjectReferences(canonical, { type: 'work', id: 'W-1' },
        [adopted, removed], known), []);
    await device.store.deleteProjectRecord('project', id, id, 'Refs');
    assert.deepEqual(state.prksEffectiveProjectReferences(rows, { type: 'work', id: 'W-00000001' },
        await device.operations(), known), rows, 'cancelled creations leave the read rows as they are');
}

const PLACE = { title: '', quote: 'the law', work_id: 'W-00000001', work_title: 'A Work', asset_id: 'A-1',
    asset_state: 'active', source_sha256: null, source_state: 'current',
    page_index_start: 0, page_index_end: 0, page_label_start: '1', page_label_end: '1' };

/* A link to a Passage moves to the Passage that corrects it: at once on the
 * page, in queue order on the server, and only there. */
async function aLinkMovesToACorrectingPassage() {
    const server = createServer(new Set(['PS-A', 'PS-B', 'PS-C']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 41);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const question = await device.store.createProjectQuestion(id, { statement: 'Said?' });
    const sent = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' },
        question_id: question.entity_id, role: 'supports', note: 'Mine' }, { label: 'First reading', passage: PLACE });
    await device.drain();
    await device.read(id);
    const shownPassage = { title: 'Second reading', quote: 'the law', work_id: 'W-00000001' };
    const move = await device.store.moveProjectLink(id, sent.entity_id, 'PS-B',
        { label: 'Second reading', kind: null, passage: shownPassage });
    assert.equal(move.operation, 'MOVE_PROJECT_LINK');
    assert.deepEqual(move.payload, { project_id: id, passage_id: 'PS-B' });
    assert.equal(move.base_revision, null, 'a move has no base');
    const shown = (await device.shown(id)).links[0];
    assert.deepEqual([shown.target.type, shown.target.id, shown.target.label, shown.target.passage],
        ['passage', 'PS-B', 'Second reading', shownPassage], 'the page shows the move before it syncs');
    assert.deepEqual([shown.role, shown.note, shown.question_id], ['supports', 'Mine', question.entity_id]);

    const titles = { get: projectId => (projectId === id ? device.cached(id) : null) };
    const ops = await device.operations();
    assert.deepEqual(state.prksEffectiveProjectReferences([{ link_id: sent.entity_id, role: 'supports',
        question_id: question.entity_id, question_statement: 'Said?', question_kind: 'question', project_id: id,
        project_title: 'Evidence', project_state: 'active' }], { type: 'passage', id: 'PS-A' }, ops, titles), [],
    'the corrected Passage no longer lists the moved link');
    assert.deepEqual(state.prksEffectiveProjectReferences([], { type: 'passage', id: 'PS-B' }, ops, titles)
        .map(row => [row.link_id, row.role, row.question_statement, row.project_title]),
    [[sent.entity_id, 'supports', 'Said?', 'Evidence']], 'the correction lists it');
    assert(state.prksProjectReferenceChanges.includes('MOVE_PROJECT_LINK'));
    assert(state.prksProjectGraphChanges.includes('MOVE_PROJECT_LINK'));

    await device.drain();
    assert.deepEqual(await device.operations(), []);
    assert.deepEqual(server.detail(id).links.map(link => [link.target.id, link.note]), [['PS-B', 'Mine']]);
    assert.equal(device.cached(id), null, 'the answer names no Passage fields: the page reads again');

    /* A move waits for the link's creation and for the correcting Passage's creation. */
    await device.read(id);
    const waiting = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    const twice = await device.store.moveProjectLink(id, waiting.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    assert.deepEqual(twice.depends_on, [waiting.op_id]);
    await device.drain();
    assert.deepEqual(server.detail(id).links.map(link => link.target.id).sort(), ['PS-B', 'PS-B']);

    /* The server moves only to a correction of the link's Passage. */
    await device.read(id);
    const wrong = await device.store.moveProjectLink(id, sent.entity_id, 'PS-C', { label: 'C', passage: PLACE });
    await device.drain();
    const [refused] = await device.operations();
    assert.equal(refused.op_id, wrong.op_id);
    assert.equal(refused.server_result.code, 'NOT_A_CORRECTION');
    assert.equal((await device.shown(id)).links.find(link => link.id === sent.entity_id).target.id, 'PS-B',
        'a refused move shows nothing');
    await device.store.resolveConflict(wrong.op_id, false);

    const long = Object.assign({}, PLACE, { quote: 'the law '.repeat(1250), page_label_start: 'a'.repeat(2500),
        page_label_end: 'a'.repeat(2500) });
    const moved = await device.store.moveProjectLink(id, sent.entity_id, 'PS-C', { label: 'C', passage: long });
    assert(moved.local_context.passage.quote.length < long.quote.length, 'a long quote is shown in part');

    await assert.rejects(device.store.moveProjectLink(id, sent.entity_id, '', {}), /Invalid move/);
    await assert.rejects(device.store.moveProjectLink(id, '', 'PS-B', {}), /Invalid move/);
    await assert.rejects(device.store.moveProjectLink(id, sent.entity_id, 'PS-B', { label: 'B' }), /Invalid move/,
        'the page cannot show a moved link without the place of its Passage');
    await assert.rejects(device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-B' } }, { label: 'B' }),
        /Invalid link/, 'nor a new one');
}

async function aMovedLinkIsListedWithoutItsProjectAndANewLinkToTheOldPassageIsQueued() {
    const server = createServer(new Set(['PS-A', 'PS-B', 'PS-C']), [], [['PS-B', 'PS-A'], ['PS-C', 'PS-B']]);
    const device = createDevice(server, 43);
    const id = (await device.store.createProject({ title: 'Unread' })).entity_id;
    const sent = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    const reference = { role: 'related', question_id: null, question_statement: null, question_kind: null,
        project_title: 'Unread', project_state: 'active' };
    await device.store.moveProjectLink(id, sent.entity_id, 'PS-B', { label: 'B', reference: reference, passage: PLACE });
    const ops = await device.operations();
    const nobody = { get: () => null };
    assert.deepEqual(state.prksEffectiveProjectReferences([], { type: 'passage', id: 'PS-B' }, ops, nobody)
        .map(row => [row.link_id, row.role, row.project_id, row.project_title, row.project_state]),
    [[sent.entity_id, 'related', id, 'Unread', 'active']], 'the move carries what the correction lists');

    const again = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    assert.notEqual(again.op_id, sent.op_id, 'the moved link no longer names the first Passage');
    const onward = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-B' } }, { passage: PLACE });
    assert.equal(onward.op_id, sent.op_id, 'the moved link already names the correction');
}

/* Each display text of a move can be longer than the 4,096 bytes of a local
 * context; the page shows less of each. */
async function aMoveWithLongDisplayTextsIsQueued() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 49);
    const id = (await device.store.createProject({ title: 'Long' })).entity_id;
    const sent = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    const wide = '\u{1F600}';
    const statement = '法'.repeat(1500);
    const reference = { role: 'supports', question_id: 'RQ-' + 'f'.repeat(32), question_statement: statement,
        question_kind: 'hypothesis', project_title: wide.repeat(240), project_state: 'archived' };
    const passage = Object.assign({}, PLACE, { title: wide.repeat(240), quote: wide.repeat(10000),
        work_title: wide.repeat(5000), asset_id: 'A-' + 'f'.repeat(32), source_sha256: 'f'.repeat(64),
        page_index_start: 100000, page_index_end: 100000,
        page_label_start: 'x'.repeat(120), page_label_end: 'x'.repeat(120) });
    const move = await device.store.moveProjectLink(id, sent.entity_id, 'PS-B',
        { label: wide.repeat(240), kind: null, reference: reference, passage: passage });
    const shown = move.local_context.reference;
    assert(shown.question_statement.endsWith('…') && statement.startsWith(shown.question_statement.slice(0, -1)),
        'a long statement is shown in part');
    assert(shown.project_title.endsWith('…') && shown.project_title.length < reference.project_title.length);
    assert.deepEqual([shown.role, shown.question_id, shown.question_kind, shown.project_state],
        ['supports', reference.question_id, 'hypothesis', 'archived']);

    const short = { role: 'related', question_id: null, question_statement: null, question_kind: null,
        project_title: 'Long', project_state: 'active' };
    const kept = await device.store.moveProjectLink(id, sent.entity_id, 'PS-A',
        { label: 'A', reference: short, passage: PLACE });
    assert.deepEqual(kept.local_context.reference, short, 'a reference that fits is kept as it is');
    assert.equal(kept.local_context.label, 'A');
}

/* A Save after a waiting move names the revision the move makes, so this
 * device's own move is no change elsewhere. */
async function aRepeatedMoveIsQueuedOnce() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 48);
    const id = (await device.store.createProject({ title: 'Two panes' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    const move = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    const again = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    assert.equal(again.op_id, move.op_id, 'the same waiting move is not queued twice');
    const edit = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'After one move' }, 0);
    assert.equal(edit.base_revision, 1);
    await device.drain();
    assert.deepEqual(await device.operations(), [], 'nothing is refused');
    assert.deepEqual(server.detail(id).links.map(row => [row.target.id, row.note, row.revision]),
        [['PS-B', 'After one move', 2]]);
}

async function anEditAfterAWaitingMoveAppliesAfterIt() {
    const server = createServer(new Set(['PS-A', 'PS-B', 'PS-C']), [], [['PS-B', 'PS-A'], ['PS-C', 'PS-B']]);
    const device = createDevice(server, 47);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    const move = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    const onward = await device.store.moveProjectLink(id, link.entity_id, 'PS-C', { label: 'C', passage: PLACE });
    const edit = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'After the moves' }, 0);
    assert.equal(edit.base_revision, 2, 'each waiting move raises the revision once');
    assert.deepEqual(edit.depends_on.filter(opId => opId === move.op_id || opId === onward.op_id),
        [move.op_id, onward.op_id]);
    await device.drain();
    assert.deepEqual(await device.operations(), [], 'nothing is refused');
    assert.deepEqual(server.detail(id).links.map(row => [row.target.id, row.note, row.revision]),
        [['PS-C', 'After the moves', 3]]);

    await device.read(id);
    const sending = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    device.loseResponses(50);
    await device.drain();
    assert.equal((await device.operations()).find(row => row.op_id === sending.op_id).attempt_count > 0, true);
    await assert.rejects(device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Unknown base' }, 3),
        /syncing or needs resolution/, 'a sent move has no known revision yet');
}

async function anEditAfterAMoveTheServerAlreadyMadeKeepsItsBase() {
    const server = createServer(new Set(['PS-A', 'PS-B', 'PS-C']), [], [['PS-B', 'PS-A'], ['PS-C', 'PS-B']]);
    const device = createDevice(server, 48);
    const other = createDevice(server, 49);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    await device.drain();
    await other.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    await other.drain();
    await device.read(id);
    assert.deepEqual(device.cached(id).links.map(row => [row.target.id, row.revision]), [['PS-B', 1]]);
    // A chooser opened before that read still moves the link to the same Passage.
    await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    await device.store.moveProjectLink(id, link.entity_id, 'PS-C', { label: 'C', passage: PLACE });
    const edit = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'After the moves' }, 1);
    assert.equal(edit.base_revision, 3);
    await device.drain();
    assert.deepEqual(await device.operations(), [], 'the move that changed nothing does not refuse the edit');
    assert.deepEqual(server.detail(id).links.map(row => [row.target.id, row.note, row.revision]),
        [['PS-C', 'After the moves', 3]]);
}

async function aMoveOfALinkBeingDeletedIsRefusedAndNotListed() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 50);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const parent = await device.store.createProjectQuestion(id, { statement: 'Why?' });
    const question = await device.store.createProjectQuestion(id,
        { statement: 'Said?', parent_question_id: parent.entity_id });
    const plain = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    const asked = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' },
        question_id: question.entity_id, role: 'supports' }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    const reference = questionId => ({ role: questionId ? 'supports' : 'related', question_id: questionId,
        question_statement: questionId ? 'Said?' : null, question_kind: questionId ? 'question' : null,
        project_title: 'Evidence', project_state: 'active' });
    const context = questionId => ({ label: 'B', passage: PLACE, reference: reference(questionId) });

    await device.store.deleteProjectRecord('link', id, plain.entity_id, 'quote');
    await assert.rejects(device.store.moveProjectLink(id, plain.entity_id, 'PS-B', context(null)),
        /being deleted/, 'a removed link cannot move');
    await device.store.deleteProjectRecord('question', id, question.entity_id, 'Said?');
    await assert.rejects(device.store.moveProjectLink(id, asked.entity_id, 'PS-B', context(question.entity_id)),
        /being deleted/, 'a link of a removed question cannot move');

    /* A move queued before this device saw the deletion: the projection keeps the deletion. */
    const move = (linkId, questionId, sequence) => ({ op_id: 'move-' + sequence, operation: 'MOVE_PROJECT_LINK',
        entity_type: 'project-link', entity_id: linkId, status: 'pending', sequence,
        payload: { project_id: id, passage_id: 'PS-B' }, local_context: context(questionId) });
    const removal = (operation, entityId, sequence) => ({ op_id: 'delete-' + sequence, operation,
        entity_type: operation === 'DELETE_PROJECT_LINK' ? 'project-link' : 'project-question', entity_id: entityId,
        status: 'pending', sequence, payload: { project_id: id } });
    const before = device.cached(id);
    const titles = { get: projectId => (projectId === id ? before : null), before: () => before };
    const target = { type: 'passage', id: 'PS-B' };
    assert.deepEqual(state.prksEffectiveProjectReferences([], target,
        [removal('DELETE_PROJECT_LINK', plain.entity_id, 1), move(plain.entity_id, null, 2)], null), []);
    assert.deepEqual(state.prksEffectiveProjectReferences([], target,
        [removal('DELETE_PROJECT_QUESTION', parent.entity_id, 1), move(asked.entity_id, question.entity_id, 2)],
        titles), [], 'a link under a removed parent question stays removed');
    assert.deepEqual(state.prksEffectiveProjectReferences([], target,
        [removal('DELETE_PROJECT', id, 1), move(plain.entity_id, null, 2)], null), []);
}

async function aRefusedMoveFailsTheEditThatWaitsForIt() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 51);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-B' } }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    const move = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    const edit = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'On B' }, 0);
    await device.drain();
    const settled = () => device.operations().then(rows => rows.map(row => [row.op_id, row.status,
        row.server_result && row.server_result.code]));
    assert.deepEqual(await settled(), [[move.op_id, 'conflict', 'DUPLICATE_LINK'],
        [edit.op_id, 'conflict', 'DEPENDENCY_FAILED']], 'the edit is not sent to the Passage the link still names');
    device.reload();
    await device.drain();
    assert.deepEqual(await settled(), [[move.op_id, 'conflict', 'DUPLICATE_LINK'],
        [edit.op_id, 'conflict', 'DEPENDENCY_FAILED']]);
    assert.deepEqual(server.detail(id).links.map(row => [row.target.id, row.note || '']), [['PS-A', ''], ['PS-B', '']]);
}

async function anEditAfterAMoveIsNotFoldedIntoAnEditBeforeIt() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 52);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const question = (await device.store.createProjectQuestion(id, { statement: 'Said?' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' },
        question_id: question }, { passage: PLACE });
    await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' }, question_id: question,
        role: 'supports' }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    const before = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Read again' }, 0);
    await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    // A supports link to PS-A exists: this role fits only the moved link.
    const after = await device.store.saveProjectRecord('link', id, link.entity_id, { role: 'supports' }, 0);
    assert.notEqual(after.op_id, before.op_id, 'the edit after the move is its own operation');
    assert.deepEqual(before.payload.fields, { note: 'Read again' });
    const again = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'On B' }, 0);
    assert.equal(again.op_id, after.op_id, 'a later edit joins the edit after the move');
    await device.drain();
    assert.deepEqual(await device.operations(), [], 'nothing is refused');
    const moved = server.detail(id).links.find(row => row.id === link.entity_id);
    assert.deepEqual([moved.target.id, moved.role, moved.note, moved.revision], ['PS-B', 'supports', 'On B', 3]);
}

async function oneChoiceOfFilesIsQueuedWholeOrNotAtAll() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 54);
    const id = (await device.store.createProject({ title: 'Files' })).entity_id;
    await device.drain();
    const file = (work) => ({ link: { target: { type: 'work', id: work }, role: 'related' }, context: { label: work } });
    await assert.rejects(device.store.createProjectLinks(id, [file('W-00000001'), { link: { target: { type: 'work' } } }]),
        error => error.prksLocalStoreCode === 'invalid_envelope');
    await assert.rejects(device.store.createProjectLinks(id, []));
    assert.deepEqual(await device.operations(), []);
    const made = await device.store.createProjectLinks(id, [file('W-00000001'), file('W-00000002'), file('W-00000001')]);
    assert.equal(made.length, 2, 'a file that is named twice is linked once');
    assert.deepEqual((await device.store.createProjectLinks(id, [file('W-00000002'), file('W-00000003')]))
        .map(op => op.payload.target.id), ['W-00000003'], 'a link that waits already is not a new one');
    await device.drain();
    assert.deepEqual(server.detail(id).links.map(held => held.target.id).sort(), ['W-00000001', 'W-00000002', 'W-00000003']);
    await device.store.deleteProjectRecord('project', id, id, 'Files');
    await assert.rejects(device.store.createProjectLinks(id, [file('W-00000001')]), /being deleted/);
}

async function oneChoiceOfMovesIsQueuedWholeOrNotAtAll() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 53);
    const kept = (await device.store.createProject({ title: 'Kept' })).entity_id;
    const doomed = (await device.store.createProject({ title: 'Doomed' })).entity_id;
    const first = await device.store.createProjectLink(kept, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    const second = await device.store.createProjectLink(doomed, { target: { type: 'passage', id: 'PS-A' } },
        { passage: PLACE });
    await device.drain();
    await device.store.deleteProjectRecord('project', doomed, doomed, 'Doomed');
    const move = (projectId, linkId) => ({ project_id: projectId, link_id: linkId, passage_id: 'PS-B',
        context: { label: 'B', passage: PLACE } });
    await assert.rejects(device.store.moveProjectLinks([move(kept, first.entity_id), move(doomed, second.entity_id)]),
        /being deleted/);
    assert.deepEqual((await device.operations()).filter(row => row.operation === 'MOVE_PROJECT_LINK'), [],
        'the move of the first link is not queued either');
    const made = await device.store.moveProjectLinks([move(kept, first.entity_id), move(kept, first.entity_id)]);
    assert.equal(made.length, 2);
    assert.equal(made[1].op_id, made[0].op_id, 'one choice that names a link twice queues one move');
}

async function anEditAfterAMoveStillMeetsAnEditFromAnotherDevice() {
    const server = createServer(new Set(['PS-A', 'PS-B']), [], [['PS-B', 'PS-A']]);
    const device = createDevice(server, 54);
    const other = createDevice(server, 55);
    const id = (await device.store.createProject({ title: 'Evidence' })).entity_id;
    const link = await device.store.createProjectLink(id, { target: { type: 'passage', id: 'PS-A' } }, { passage: PLACE });
    await device.drain();
    await device.read(id);
    await other.store.saveProjectRecord('link', id, link.entity_id, { note: 'Theirs' }, 0);
    await other.drain();
    const move = await device.store.moveProjectLink(id, link.entity_id, 'PS-B', { label: 'B', passage: PLACE });
    const edit = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Mine' }, 0);
    assert.equal(edit.base_revision, 1);
    await device.drain();
    const refused = (await device.operations()).find(row => row.op_id === edit.op_id);
    assert.equal(refused && refused.server_result && refused.server_result.code, 'REVISION_CONFLICT',
        'the move does not hide the other device\'s note');
    assert.equal(server.detail(id).links[0].note, 'Theirs');
    assert.equal(server.detail(id).links[0].target.id, 'PS-B');

    /* An answer that reaches the store twice counts once. */
    await device.store.resolveConflict(edit.op_id, false);
    await device.read(id);
    const again = await device.store.moveProjectLink(id, link.entity_id, 'PS-A', { label: 'A', passage: PLACE });
    const waiting = await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Later' }, 2);
    assert.equal(waiting.base_revision, 3);
    await device.store.settleLinkEditBase(again.op_id, false);
    await device.store.settleLinkEditBase(again.op_id, false);
    assert.equal((await device.operations()).find(row => row.op_id === waiting.op_id).base_revision, 2);
}

async function aLinkToAWorkMergedAwayIsRefusedWithItsText() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 31);
    const id = (await device.store.createProject({ title: 'Merged while offline' })).entity_id;
    const link = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, question_id: null, role: 'related', note: 'Read chapter 2' },
        { label: 'Source' });
    server.mergeWork('W-00000001', 'W-00000002');
    await device.drain();
    assert.deepEqual((await device.operations()).map(op => [op.operation, op.status]),
        [['CREATE_PROJECT', 'acknowledged'], ['CREATE_PROJECT_LINK', 'conflict']],
        'the Project is made and the link is refused');
    const refused = (await device.operations())[1];
    assert.deepEqual(refused.server_result,
        { code: 'WORK_MERGED', work_id: 'W-00000001', target_work_id: 'W-00000002' });
    assert.equal(refused.payload.note, 'Read chapter 2', 'the refused link keeps the note');
    assert.equal(refused.entity_id, link.entity_id);
    assert.deepEqual(server.detail(id).links, [], 'no link names the Work kept in its place');
    await device.read(id);
    assert.deepEqual((await device.shown(id)).links, [], 'a refused link is not shown as a link');
    await device.store.resolveConflict(refused.op_id, false);
    device.reload();
    await device.drain();
    assert.deepEqual(await device.operations(), []);
}

async function aLinkEditMadeBeforeAMergeConflictsAndAppliesToTheMovedLink() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 32);
    const id = (await device.store.createProject({ title: 'Edited before a merge' })).entity_id;
    const link = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000001' }, question_id: null, role: 'related' }, {});
    await device.drain();
    await device.read(id);
    await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Typed before the merge' }, 0);
    server.mergeWork('W-00000001', 'W-00000002');
    await device.drain();
    const [refused] = await device.operations();
    assert.deepEqual([refused.status, refused.server_result.code, refused.server_result.changed_fields],
        ['conflict', 'REVISION_CONFLICT', 'note']);
    await device.read(id);
    await device.store.resolveConflict(refused.op_id, true);
    await device.drain();
    assert.deepEqual(await device.operations(), []);
    const [moved] = server.detail(id).links;
    assert.deepEqual([moved.id, moved.target.id, moved.note],
        [link.entity_id, 'W-00000002', 'Typed before the merge']);
}

async function changesToALinkOfADeletedRecordKeepTheirText() {
    const server = createServer(RECORDS);
    const device = createDevice(server, 33);
    const id = (await device.store.createProject({ title: 'Deleted elsewhere' })).entity_id;
    const link = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000003' }, question_id: null, role: 'related' }, {});
    await device.drain();
    await device.read(id);
    await device.store.saveProjectRecord('link', id, link.entity_id, { note: 'Kept' }, 0);
    const late = await device.store.createProjectLink(id,
        { target: { type: 'work', id: 'W-00000003' }, question_id: null, role: 'related', locator: 'p. 4' }, {});
    server.deleteRecord('W-00000003');
    await device.drain();
    const refused = await device.operations();
    assert.deepEqual(refused.map(op => [op.operation, op.status, op.server_result.code]), [
        ['SET_PROJECT_LINK_FIELDS', 'conflict', 'ENTITY_NOT_FOUND'],
        ['CREATE_PROJECT_LINK', 'conflict', 'TARGET_NOT_FOUND'],
    ]);
    assert.equal(refused[0].payload.fields.note, 'Kept');
    assert.equal(refused[1].entity_id, late.entity_id);
    await device.read(id);
    assert.deepEqual((await device.shown(id)).links, []);
    for (const op of refused) await device.store.resolveConflict(op.op_id, false);
    assert.deepEqual(await device.operations(), []);
}

/* ---- generated sequences ---- */

async function sequence(seed, steps) {
    const random = rng(seed);
    const pick = list => list[Math.floor(random() * list.length)];
    const server = createServer(RECORDS);
    const device = createDevice(server, 100 + seed);
    const other = createDevice(server, 5000 + seed);
    const made = [];
    let remote = false;
    let words = 0;
    const word = () => 'text ' + (words += 1);
    const trace = [];

    const actions = {
        async createProject() {
            if (made.length >= 2) return;
            made.push((await device.store.createProject({ title: word() })).entity_id);
        },
        async editProject(id) {
            const shown = await device.shown(id);
            if (!shown) return;
            await device.store.saveProjectRecord('project', id, id,
                pick([{ title: word() }, { purpose: word(), state: pick(['active', 'paused']) }, { scope: word() }]),
                shown.revision);
        },
        async addQuestion(id) {
            const shown = await device.shown(id);
            if (!shown || shown.questions.length >= 6) return;
            const parent = random() < 0.4 && shown.questions.length ? pick(shown.questions) : null;
            await device.store.createProjectQuestion(id, { statement: word(),
                kind: parent ? parent.kind : pick(['question', 'open_problem']),
                parent_question_id: parent ? parent.id : null });
        },
        async editQuestion(id) {
            const shown = await device.shown(id);
            if (!shown || !shown.questions.length) return;
            const question = pick(shown.questions);
            await device.store.saveProjectRecord('question', id, question.id,
                pick([{ statement: word() }, { notes: word() }, { state: 'resolved', resolution: word() }]),
                question.revision);
        },
        async moveQuestion(id) {
            const shown = await device.shown(id);
            if (!shown || !shown.questions.length) return;
            const question = pick(shown.questions);
            const kind = question.parent_question_id ? null : question.kind;
            const siblings = shown.questions.filter(q => q.id !== question.id &&
                q.parent_question_id === question.parent_question_id && (kind === null || q.kind === kind));
            await device.store.moveProjectQuestion(id, question.id,
                siblings.length && random() < 0.7 ? pick(siblings).id : null, kind);
        },
        async deleteQuestion(id) {
            const shown = await device.shown(id);
            if (!shown || !shown.questions.length) return;
            const question = pick(shown.questions);
            await device.store.deleteProjectRecord('question', id, question.id, question.statement);
        },
        async addLink(id) {
            const shown = await device.shown(id);
            if (!shown) return;
            const question = random() < 0.7 && shown.questions.length ? pick(shown.questions) : null;
            const target = pick(Array.from(RECORDS));
            const link = { target: { type: typeOf(target), id: target }, question_id: question ? question.id : null,
                role: question ? pick(['related', 'supports', 'contrary', 'answer']) : 'related' };
            // The page offers no link the Project already shows.
            if (shown.links.some(held => held.question_id === link.question_id && held.role === link.role &&
                held.target.id === target && held.locator === '')) return;
            await device.store.createProjectLink(id, link, { label: target });
        },
        async editLink(id) {
            const shown = await device.shown(id);
            if (!shown || !shown.links.length) return;
            const link = pick(shown.links);
            await device.store.saveProjectRecord('link', id, link.id, { note: word() }, link.revision);
        },
        async removeLink(id) {
            const shown = await device.shown(id);
            if (!shown || !shown.links.length) return;
            const link = pick(shown.links);
            await device.store.deleteProjectRecord('link', id, link.id, 'link');
        },
        async deleteProject(id) {
            if (random() < 0.8) return;
            await device.store.deleteProjectRecord('project', id, id, 'project');
        },
        async reload() { device.reload(); },
        async drain() {
            device.loseResponses(random() < 0.4 ? 1 + Math.floor(random() * 2) : 0);
            await device.drain();
        },
        async read(id) {
            // A page read lands only on a queue with nothing sent and unanswered.
            if ((await device.operations()).some(op => op.attempt_count > 0 && op.status !== 'conflict')) return;
            await device.read(id);
        },
        async remoteEdit(id) {
            const held = server.detail(id);
            if (!held) return;
            remote = true;
            await other.read(id);
            const question = held.questions.length ? pick(held.questions) : null;
            const change = pick(['title', 'question', 'delete', 'add']);
            if (change === 'title') await other.store.saveProjectRecord('project', id, id, { title: word() }, held.revision);
            else if (change === 'question' && question) {
                await other.store.saveProjectRecord('question', id, question.id, { notes: word() }, question.revision);
            } else if (change === 'delete' && question) {
                await other.store.deleteProjectRecord('question', id, question.id, 'q');
            } else await other.store.createProjectQuestion(id, { statement: word() });
            await other.drain();
        },
        async remoteRecord() {
            remote = true;
            const works = Array.from(server.records).filter(record => typeOf(record) === 'work');
            if (works.length >= 2 && random() < 0.5) server.mergeWork(works[0], works[1]);
            else if (server.records.size > 1) server.deleteRecord(pick(Array.from(server.records)));
        },
    };
    const weighted = ['createProject', 'editProject', 'editProject', 'addQuestion', 'addQuestion', 'addQuestion',
        'editQuestion', 'editQuestion', 'moveQuestion', 'moveQuestion', 'deleteQuestion', 'addLink', 'addLink',
        'editLink', 'removeLink', 'deleteProject', 'reload', 'drain', 'drain', 'read'];
    const withRemote = seed % 3 === 0;

    try {
        await actions.createProject();
        for (let step = 0; step < steps; step += 1) {
            const name = withRemote && random() < 0.12 ? pick(['remoteEdit', 'remoteEdit', 'remoteRecord'])
                : pick(weighted);
            const id = pick(made);
            trace.push(name);
            try {
                await actions[name](id);
            } catch (error) {
                // The store refuses an edit of a record that is syncing, refused or being deleted.
                if (!['scope_busy', 'entity_deleted', 'dependency_failed'].includes(error.prksLocalStoreCode)) throw error;
            }
            if (!remote) {
                for (const project of made) {
                    // A dropped copy shows nothing until the page reads again.
                    if (device.cached(project) === null && server.detail(project)) await actions.read(project);
                    if (device.cached(project) === null && server.detail(project)) continue;
                    await agrees(server, device, project, 'step ' + step + ' ' + name);
                }
            }
        }
        device.loseResponses(0);
        for (let round = 0; round < 12; round += 1) {
            await device.drain();
            const refusals = (await device.operations()).filter(op => op.status === 'conflict');
            if (!refusals.length && !(await device.operations()).length) break;
            for (const op of refusals) {
                if (!(await device.operations()).some(row => row.op_id === op.op_id && row.status === 'conflict')) continue;
                const reapply = op.server_result.code === 'REVISION_CONFLICT' && random() < 0.5;
                await device.store.resolveConflict(op.op_id, reapply);
            }
        }
        // An acknowledged row that a discarded refusal waited for leaves at the next page load.
        device.reload();
        await device.drain();
        assert.deepEqual((await device.operations()).map(op => op.operation + ':' + op.status), [], 'the queue drains');
        if (!remote) {
            for (const project of made) {
                // A dropped copy is read again: only a held copy can be wrong.
                if (device.cached(project) === null && server.detail(project)) continue;
                assert.deepEqual(comparable(device.cached(project)), comparable(server.detail(project)),
                    'the cached Project equals the server');
            }
        }
    } catch (error) {
        error.message = 'seed ' + seed + ' [' + trace.join(' ') + ']: ' + error.message;
        throw error;
    }
}

async function main() {
    await offlineWorkSurvivesAReloadAndSyncsInOrder();
    await aLostResponseReplaysAndAppliesOnce();
    await aSecondSaveJoinsAnUnsentOneAndWaitsForASentOne();
    await deletingWhatWasNeverSentLeavesNothing();
    await anEditOfAFieldChangedElsewhereIsRefusedAndReapplied();
    await aRefusedCreationKeepsEveryIntentThatWaitedForIt();
    await concurrentMovesOfDifferentQuestionsBothApply();
    await aDeleteWinsOverEditsQueuedBeforeIt();
    await aTwinLinkKeepsTheStoredOne();
    await aLinkChangedWhileItsCreationSettlesNamesTheStoredOne();
    await theUndoOfALinkLeavesOneThatChangedSince();
    await aLinkAddedAgainAfterAQueuedDeletionIsCreatedAgain();
    await aLinkEditedAwayLeavesItsFirstIdentityFree();
    await aQuestionDeletedElsewhereFirstLeavesNoCountedList();
    await aDeletedQuestionLeavesNoGuessedCopy();
    await aCreationAnsweredAfterTheProjectWentLeavesNoCopy();
    aLateAcknowledgementLeavesNewerRecordsAlone();
    await theListFollowsAcknowledgements();
    await referencesShowPendingLinks();
    await aLinkMovesToACorrectingPassage();
    await aMovedLinkIsListedWithoutItsProjectAndANewLinkToTheOldPassageIsQueued();
    await anEditAfterAWaitingMoveAppliesAfterIt();
    await anEditAfterAMoveTheServerAlreadyMadeKeepsItsBase();
    await aMoveOfALinkBeingDeletedIsRefusedAndNotListed();
    await aRefusedMoveFailsTheEditThatWaitsForIt();
    await anEditAfterAMoveIsNotFoldedIntoAnEditBeforeIt();
    await oneChoiceOfFilesIsQueuedWholeOrNotAtAll();
    await oneChoiceOfMovesIsQueuedWholeOrNotAtAll();
    await anEditAfterAMoveStillMeetsAnEditFromAnotherDevice();
    await aRepeatedMoveIsQueuedOnce();
    await aMoveWithLongDisplayTextsIsQueued();
    await aLinkToAWorkMergedAwayIsRefusedWithItsText();
    await aLinkEditMadeBeforeAMergeConflictsAndAppliesToTheMovedLink();
    await changesToALinkOfADeletedRecordKeepTheirText();
    const seed = Number(process.env.PRKS_PROJECT_SEED || 315);
    const runs = Number(process.env.PRKS_PROJECT_RUNS || 60);
    for (let run = 0; run < runs; run += 1) await sequence(seed + run, 40);
    console.log('All ' + checks + ' project checks passed');
}

main()
    .then(() => process.exit(0))
    .catch(error => { console.error(error); process.exit(1); });
