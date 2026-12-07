/**
 * Research Projects: pending overlays, acknowledgements and the sync handlers.
 *
 * A Project's detail is one cached entity that holds its questions and links.
 * Every view is a projection: the acknowledged detail with the durable
 * operations applied in queue order. Nothing writes a pending value into the
 * cache. An acknowledgement applies its operation to the cached detail, so a
 * Project stays readable offline between the acknowledgement and the next read.
 */
(function (root) {
    'use strict';

    const INDEX_KIND = 'project-index';
    const INDEX_ID = 'all';
    const DETAIL_KIND = 'project';
    const TYPES = Object.freeze(['project', 'project-question', 'project-link']);

    function isProjectOperation(op) {
        return !!op && TYPES.indexOf(op.entity_type) !== -1 && typeof op.entity_id === 'string';
    }

    /** The Project an operation changes. */
    function projectIdOf(op) {
        if (!isProjectOperation(op)) return null;
        if (op.entity_type === 'project') return op.entity_id;
        const id = op.payload && op.payload.project_id;
        return typeof id === 'string' ? id : null;
    }

    /* A refused operation changes nothing the user sees: the refusal names it. */
    function awaitsServer(op) {
        return !!op && op.status !== 'acknowledged' && op.status !== 'conflict';
    }

    function bySequence(a, b) {
        return (a.sequence || 0) - (b.sequence || 0);
    }

    function pendingFor(operations, projectId) {
        return (operations || []).filter(op => awaitsServer(op) && projectIdOf(op) === projectId)
            .slice().sort(bySequence);
    }

    function text(value) {
        return value == null ? '' : String(value);
    }

    /* The server's timestamp spelling, from the operation's ISO time. */
    function stamp(op) {
        return text(op.created_at).slice(0, 19).replace('T', ' ');
    }

    function byOrder(a, b) {
        return a.order_index - b.order_index || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    }

    /* ---- one operation on one detail ---- */

    function createdProject(op) {
        const p = op.payload || {};
        const at = stamp(op);
        return {
            id: op.entity_id, title: text(p.title), purpose: text(p.purpose), description: text(p.description),
            scope: text(p.scope), state: text(p.state) || 'active', revision: 0,
            created_at: at, updated_at: at, questions: [], links: [],
        };
    }

    function createdQuestion(detail, op) {
        const p = op.payload || {};
        const at = stamp(op);
        const last = detail.questions.reduce((max, q) => Math.max(max, q.order_index), -1);
        return {
            id: op.entity_id, parent_question_id: p.parent_question_id == null ? null : p.parent_question_id,
            kind: text(p.kind) || 'question', statement: text(p.statement), notes: text(p.notes),
            state: text(p.state) || 'open', resolution: text(p.resolution), order_index: last + 1,
            revision: 0, created_at: at, updated_at: at,
        };
    }

    /* What the page shows for the linked record until the server names it. */
    function linkTarget(detail, op) {
        const target = (op.payload && op.payload.target) || {};
        const shown = op.local_context && typeof op.local_context === 'object' ? op.local_context : {};
        const out = { type: text(target.type), id: text(target.id), label: text(shown.label),
            kind: shown.kind == null ? null : text(shown.kind), project_id: null, project_title: null };
        if (out.type === 'question') {
            const question = detail.questions.find(q => q.id === out.id);
            if (question) {
                out.label = question.statement;
                out.kind = question.kind;
                out.project_id = detail.id;
                out.project_title = detail.title;
            } else {
                out.project_id = shown.project_id == null ? null : text(shown.project_id);
                out.project_title = shown.project_title == null ? null : text(shown.project_title);
            }
        }
        return out;
    }

    /* The server keeps one link per question, role, record and locator. */
    function sameLink(link, payload) {
        const target = payload.target || {};
        return link.question_id === (payload.question_id == null ? null : payload.question_id) &&
            link.role === (text(payload.role) || 'related') && link.locator === text(payload.locator) &&
            !!link.target && link.target.type === target.type && link.target.id === target.id;
    }

    function createdLink(detail, op, id) {
        const p = op.payload || {};
        const at = stamp(op);
        return {
            id: id, question_id: p.question_id == null ? null : p.question_id, role: text(p.role) || 'related',
            target: linkTarget(detail, op), locator: text(p.locator), note: text(p.note),
            revision: 0, created_at: at, updated_at: at,
        };
    }

    function withFields(record, fields, revision) {
        const out = Object.assign({}, record, fields && typeof fields === 'object' ? fields : {});
        if (Number.isSafeInteger(revision)) out.revision = revision;
        return out;
    }

    function replaced(rows, id, change) {
        return rows.map(row => (row.id === id ? change(row) : row));
    }

    /* A question, its subquestions and every link under or to them. */
    function withoutQuestion(detail, questionId) {
        const gone = new Set([questionId]);
        for (let grew = true; grew;) {
            grew = false;
            detail.questions.forEach(function (q) {
                if (q.parent_question_id && gone.has(q.parent_question_id) && !gone.has(q.id)) {
                    gone.add(q.id);
                    grew = true;
                }
            });
        }
        return Object.assign({}, detail, {
            questions: detail.questions.filter(q => !gone.has(q.id)),
            links: detail.links.filter(link => !(link.question_id && gone.has(link.question_id)) &&
                !(link.target && link.target.type === 'question' && gone.has(link.target.id))),
        });
    }

    /* The server's move: the list keeps its places and the questions change seats. */
    function moved(detail, op) {
        const p = op.payload || {};
        const question = detail.questions.find(q => q.id === op.entity_id);
        if (!question) return detail;
        const siblings = detail.questions.filter(q => q.parent_question_id === question.parent_question_id &&
            (p.kind == null || q.kind === p.kind)).slice().sort(byOrder);
        const ids = siblings.map(q => q.id);
        const after = p.after_question_id == null ? null : p.after_question_id;
        if (ids.indexOf(op.entity_id) === -1 || (after !== null && ids.indexOf(after) === -1)) return detail;
        const rest = ids.filter(id => id !== op.entity_id);
        const at = after === null ? 0 : rest.indexOf(after) + 1;
        const desired = rest.slice(0, at).concat([op.entity_id], rest.slice(at));
        const place = new Map(desired.map((id, i) => [id, siblings[i].order_index]));
        return Object.assign({}, detail, {
            questions: detail.questions.map(q => (place.has(q.id) && place.get(q.id) !== q.order_index
                ? Object.assign({}, q, { order_index: place.get(q.id) }) : q)),
        });
    }

    /**
     * `detail` with one operation applied, or `null` when the operation
     * deletes the Project. `ack` is the server's acknowledgement when there
     * is one: it names the revision an edit made and the link a create kept.
     */
    function applyOperation(detail, op, ack) {
        if (!isProjectOperation(op)) return detail;
        const answer = ack && typeof ack === 'object' ? ack : {};
        const p = op.payload || {};
        if (op.operation === 'CREATE_PROJECT') return detail || createdProject(op);
        if (!detail || projectIdOf(op) !== detail.id) return detail;
        switch (op.operation) {
            case 'SET_PROJECT_FIELDS':
                return withFields(detail, p.fields, answer.server_revision);
            case 'DELETE_PROJECT':
                return null;
            case 'CREATE_PROJECT_QUESTION': {
                if (detail.questions.some(q => q.id === op.entity_id)) return detail;
                const parent = p.parent_question_id == null ? null : p.parent_question_id;
                if (parent !== null && !detail.questions.some(q => q.id === parent)) return detail;
                return Object.assign({}, detail,
                    { questions: detail.questions.concat([createdQuestion(detail, op)]) });
            }
            case 'SET_PROJECT_QUESTION_FIELDS':
                return Object.assign({}, detail, { questions: replaced(detail.questions, op.entity_id,
                    q => withFields(q, p.fields, answer.server_revision)) });
            case 'MOVE_PROJECT_QUESTION':
                return moved(detail, op);
            case 'DELETE_PROJECT_QUESTION':
                return withoutQuestion(detail, op.entity_id);
            case 'CREATE_PROJECT_LINK': {
                const id = typeof answer.stored_link_id === 'string' ? answer.stored_link_id : op.entity_id;
                const question = p.question_id == null ? null : p.question_id;
                if (detail.links.some(link => link.id === id || sameLink(link, p))) return detail;
                if (question !== null && !detail.questions.some(q => q.id === question)) return detail;
                return Object.assign({}, detail, { links: detail.links.concat([createdLink(detail, op, id)]) });
            }
            case 'SET_PROJECT_LINK_FIELDS':
                return Object.assign({}, detail, { links: replaced(detail.links, op.entity_id,
                    link => withFields(link, p.fields, answer.server_revision)) });
            case 'DELETE_PROJECT_LINK':
                return Object.assign({}, detail, { links: detail.links.filter(link => link.id !== op.entity_id) });
            default:
                return detail;
        }
    }

    /* ---- effective projections ---- */

    /** The Project a user should see: `detail` (or none) with the pending operations applied. */
    function effectiveProjectDetail(detail, projectId, operations) {
        let out = detail && detail.id === projectId ? detail : null;
        pendingFor(operations, projectId).forEach(function (op) { out = applyOperation(out, op, null); });
        return out;
    }

    function summaryOf(detail) {
        const questions = detail.questions.filter(q => q.kind === 'question');
        return {
            id: detail.id, title: detail.title, purpose: detail.purpose, state: detail.state,
            revision: detail.revision, question_count: questions.length,
            open_question_count: questions.filter(q => q.state === 'open' || q.state === 'partly_answered').length,
            open_problem_count: detail.questions.length - questions.length,
            link_count: detail.links.length, created_at: detail.created_at, updated_at: detail.updated_at,
        };
    }

    /* The list endpoint's order: ASCII-lowercased title, then id. */
    function byTitle(a, b) {
        const lower = value => text(value).replace(/[A-Z]/g, c => c.toLowerCase());
        const x = lower(a.title);
        const y = lower(b.title);
        return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    }

    /* The edited fields a list row shows. */
    function summaryFields(fields) {
        const out = {};
        ['title', 'purpose', 'state'].forEach(function (name) {
            if (fields && typeof fields[name] === 'string') out[name] = fields[name];
        });
        return out;
    }

    /**
     * The Projects list a user should see. A pending Project and a pending
     * rename or state show; a pending delete hides. Counts of an acknowledged
     * Project stay the server's until its changes are acknowledged.
     */
    function effectiveProjects(rows, operations) {
        if (!Array.isArray(rows)) return rows;
        const ids = [];
        const byId = new Map();
        rows.forEach(function (row) {
            if (!row || byId.has(row.id)) return;
            ids.push(row.id);
            byId.set(row.id, row);
        });
        const created = new Map();
        (operations || []).filter(awaitsServer).slice().sort(bySequence).forEach(function (op) {
            const id = projectIdOf(op);
            if (id === null) return;
            if (op.operation === 'CREATE_PROJECT' && !byId.has(id)) {
                created.set(id, createdProject(op));
                ids.push(id);
                byId.set(id, summaryOf(created.get(id)));
                return;
            }
            if (!byId.has(id)) return;
            if (created.has(id)) {
                const next = applyOperation(created.get(id), op, null);
                if (next) {
                    created.set(id, next);
                    byId.set(id, summaryOf(next));
                } else {
                    byId.delete(id);
                }
            } else if (op.operation === 'SET_PROJECT_FIELDS') {
                const next = Object.assign({}, byId.get(id), summaryFields(op.payload && op.payload.fields));
                byId.set(id, next);
            } else if (op.operation === 'DELETE_PROJECT') {
                byId.delete(id);
            }
        });
        return ids.filter(id => byId.has(id)).map(id => byId.get(id)).sort(byTitle);
    }

    /**
     * The Projects that link to one record, with pending links added and
     * pending removals taken out. `titles` names the Projects this page knows.
     */
    function effectiveReferences(rows, target, operations, titles) {
        if (!Array.isArray(rows) || !target) return rows;
        let out = rows.slice();
        (operations || []).filter(awaitsServer).slice().sort(bySequence).forEach(function (op) {
            const p = op.payload || {};
            if (op.operation === 'DELETE_PROJECT') out = out.filter(row => row.project_id !== op.entity_id);
            else if (op.operation === 'DELETE_PROJECT_LINK') out = out.filter(row => row.link_id !== op.entity_id);
            else if (op.operation === 'DELETE_PROJECT_QUESTION') {
                out = out.filter(row => row.question_id !== op.entity_id);
            } else if (op.operation === 'SET_PROJECT_LINK_FIELDS' && p.fields && typeof p.fields.role === 'string') {
                out = out.map(row => (row.link_id === op.entity_id ? Object.assign({}, row, { role: p.fields.role }) : row));
            } else if (op.operation === 'SET_PROJECT_FIELDS' && p.fields) {
                out = out.map(row => (row.project_id !== op.entity_id ? row : Object.assign({}, row,
                    typeof p.fields.title === 'string' ? { project_title: p.fields.title } : {},
                    typeof p.fields.state === 'string' ? { project_state: p.fields.state } : {})));
            } else if (op.operation === 'CREATE_PROJECT_LINK' && p.target && p.target.type === target.type &&
                p.target.id === target.id && !out.some(row => row.link_id === op.entity_id)) {
                const known = titles && titles.get(p.project_id);
                if (!known) return;
                const question = p.question_id == null ? null
                    : (known.questions || []).find(q => q.id === p.question_id) || null;
                out.push({
                    link_id: op.entity_id, role: text(p.role) || 'related',
                    question_id: p.question_id == null ? null : p.question_id,
                    question_statement: question ? question.statement : null,
                    question_kind: question ? question.kind : null,
                    project_id: p.project_id, project_title: text(known.title), project_state: text(known.state) || 'active',
                });
            }
        });
        return out;
    }

    /* ---- acknowledgements ---- */

    /* The operations that change what a record page lists under "In Research Projects". */
    const REFERENCE_CHANGES = Object.freeze(['SET_PROJECT_FIELDS', 'DELETE_PROJECT', 'SET_PROJECT_QUESTION_FIELDS',
        'DELETE_PROJECT_QUESTION', 'CREATE_PROJECT_LINK', 'SET_PROJECT_LINK_FIELDS', 'DELETE_PROJECT_LINK']);

    function isRevision(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function merge(kind, id, change) {
        if (typeof root.prksOfflineMergeEntity !== 'function') return Promise.resolve(false);
        return Promise.resolve(root.prksOfflineMergeEntity(kind, id, change)).catch(() => false);
    }

    function drop(kind, id) {
        if (typeof root.prksOfflineInvalidateEntity !== 'function') return Promise.resolve(false);
        return Promise.resolve(root.prksOfflineInvalidateEntity(kind, id)).catch(() => false);
    }

    function isDetail(value, id) {
        return !!value && value.id === id && Array.isArray(value.questions) && Array.isArray(value.links);
    }

    function indexRows(held) {
        return Array.isArray(held) ? held : null;
    }

    /**
     * Apply an acknowledged operation to the cached detail and list. A cache
     * that holds the Project and cannot take the change is dropped, so the
     * next read asks the server.
     */
    async function reconcile(data, op) {
        const projectId = projectIdOf(op);
        if (projectId === null) return true;
        const removes = op.operation === 'DELETE_PROJECT';
        let detail = null;
        if (removes) {
            await drop(DETAIL_KIND, projectId);
        } else if (!await merge(DETAIL_KIND, projectId, function (held) {
            detail = applyOperation(isDetail(held, projectId) ? held : null, op, data);
            return detail;
        }) && detail) {
            detail = null;
            await drop(DETAIL_KIND, projectId);
        }
        let wanted = false;
        const listed = await merge(INDEX_KIND, INDEX_ID, function (held) {
            const rows = indexRows(held);
            if (!rows) return null;
            const at = rows.findIndex(row => row && row.id === projectId);
            wanted = removes ? at !== -1 : !!detail || (at !== -1 && op.operation === 'SET_PROJECT_FIELDS');
            if (!wanted) return null;
            if (removes) return rows.filter((_row, i) => i !== at);
            const row = detail ? summaryOf(detail)
                : Object.assign({}, rows[at], summaryFields(op.payload && op.payload.fields),
                    isRevision(data && data.server_revision) ? { revision: data.server_revision } : {});
            return (at === -1 ? [row].concat(rows) : rows.map((old, i) => (i === at ? row : old))).sort(byTitle);
        });
        if (wanted && !listed) await drop(INDEX_KIND, INDEX_ID);
        if (REFERENCE_CHANGES.indexOf(op.operation) !== -1 &&
            typeof root.prksOfflineMarkProjectReferencesChanged === 'function') {
            root.prksOfflineMarkProjectReferencesChanged();
        }
        return true;
    }

    /* ---- sync handlers ---- */

    const ID_FIELD = Object.freeze({ project: 'project_id', 'project-question': 'question_id',
        'project-link': 'link_id' });
    const EDITS = Object.freeze(['SET_PROJECT_FIELDS', 'SET_PROJECT_QUESTION_FIELDS', 'SET_PROJECT_LINK_FIELDS']);

    function isResult(data, op) {
        if (!data || data[ID_FIELD[op.entity_type]] !== op.entity_id) return false;
        if (data.code === 'ACKNOWLEDGED') {
            if (typeof data.changed !== 'boolean') return false;
            if (EDITS.indexOf(op.operation) !== -1) return isRevision(data.server_revision);
            return op.operation !== 'CREATE_PROJECT_LINK' || typeof data.stored_link_id === 'string';
        }
        if (data.code === 'REVISION_CONFLICT') {
            return isRevision(data.current_revision) && Array.isArray(data.fields) &&
                data.fields.every(name => typeof name === 'string');
        }
        if (data.code === 'FUTURE_REVISION') return isRevision(data.current_revision);
        return typeof data.code === 'string' && /^[A-Z][A-Z_]*$/.test(data.code);
    }

    function terminal(data) {
        const out = { code: data.code };
        if (isRevision(data.current_revision)) out.current_revision = data.current_revision;
        if (Array.isArray(data.fields)) out.changed_fields = data.fields.join(',');
        return { conflict: out };
    }

    /* A record the server refused to create cannot take what waits for it. */
    const createHandler = Object.freeze({ isResult, terminal, reconcile, failDependentsOnConflict: true });
    const handler = Object.freeze({ isResult, terminal, reconcile });

    /* ---- reads ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Research Projects are not available.');
        return runtime;
    }

    async function projectOperations() {
        let rows;
        try { rows = await sync().store.listOperations(); } catch (_e) { return []; }
        return (Array.isArray(rows) ? rows : []).filter(isProjectOperation);
    }

    const api = {
        PRKS_PROJECT_INDEX_KIND: INDEX_KIND,
        PRKS_PROJECT_INDEX_ID: INDEX_ID,
        prksIsProjectOperation: isProjectOperation,
        prksProjectIdOfOperation: projectIdOf,
        prksApplyProjectOperation: applyOperation,
        prksEffectiveProjectDetail: effectiveProjectDetail,
        prksEffectiveProjects: effectiveProjects,
        prksEffectiveProjectReferences: effectiveReferences,
        prksProjectSummaryOf: summaryOf,
        prksProjectOperations: projectOperations,
        prksReconcileProjectOperation: reconcile,
        prksProjectCreateSyncHandler: createHandler,
        prksProjectSyncHandler: handler,
    };
    Object.assign(root, api);
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
