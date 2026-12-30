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

    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports ? require('./sync-reconcile.js') : null);
    if (!reconcileCore) throw new Error('project-state.js requires sync-reconcile.js');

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
            scope: text(p.scope), state: text(p.state) || 'active', color: '', symbol: '', revision: 0,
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
        if (out.type === 'passage' && shown.passage && typeof shown.passage === 'object') {
            out.passage = Object.assign({}, shown.passage);
        }
        return out;
    }

    /* What the page shows for the correcting Passage a link moves to. */
    function movedTarget(op) {
        const shown = op.local_context && typeof op.local_context === 'object' ? op.local_context : {};
        const out = { type: 'passage', id: text(op.payload && op.payload.passage_id), label: text(shown.label),
            kind: shown.kind == null ? null : text(shown.kind), project_id: null, project_title: null };
        if (shown.passage && typeof shown.passage === 'object') out.passage = Object.assign({}, shown.passage);
        return out;
    }

    function referenceOf(link, known, linkId, projectId) {
        const question = link.question_id == null ? null
            : (known.questions || []).find(q => q.id === link.question_id) || null;
        return {
            link_id: linkId, role: link.role, question_id: link.question_id == null ? null : link.question_id,
            question_statement: question ? question.statement : null,
            question_kind: question ? question.kind : null,
            project_id: projectId, project_title: text(known.title), project_state: text(known.state) || 'active',
        };
    }

    /* The reference the page chose to move, kept with the move: this page
     * need not have read the link's Project. */
    function movedReference(op) {
        const shown = op.local_context && typeof op.local_context === 'object' ? op.local_context.reference : null;
        if (!shown || typeof shown !== 'object' || typeof shown.role !== 'string') return null;
        const asked = typeof shown.question_id === 'string' && shown.question_id ? shown.question_id : null;
        return {
            link_id: op.entity_id, role: shown.role, question_id: asked,
            question_statement: asked && typeof shown.question_statement === 'string' ? shown.question_statement : null,
            question_kind: asked && typeof shown.question_kind === 'string' ? shown.question_kind : null,
            project_id: op.payload.project_id, project_title: text(shown.project_title),
            project_state: text(shown.project_state) || 'active',
        };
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

    /* The id the server kept for a link creation: the acknowledgement names
     * it, and the queued creation holds it once the store adopted it. */
    function keptLinkId(op, answer) {
        if (typeof answer.stored_link_id === 'string') return answer.stored_link_id;
        return typeof op.stored_link_id === 'string' ? op.stored_link_id : op.entity_id;
    }

    function withFields(record, fields, revision) {
        const out = Object.assign({}, record, fields && typeof fields === 'object' ? fields : {});
        if (Number.isSafeInteger(revision)) out.revision = revision;
        return out;
    }

    function replaced(rows, id, change) {
        return rows.map(row => (row.id === id ? change(row) : row));
    }

    /* The ids of a question and its subquestions. */
    function subtree(questions, questionId) {
        const gone = new Set([questionId]);
        for (let grew = true; grew;) {
            grew = false;
            questions.forEach(function (q) {
                if (q.parent_question_id && gone.has(q.parent_question_id) && !gone.has(q.id)) {
                    gone.add(q.id);
                    grew = true;
                }
            });
        }
        return gone;
    }

    /* A question, its subquestions and every link under or to them. */
    function withoutQuestion(detail, questionId) {
        const gone = subtree(detail.questions, questionId);
        return Object.assign({}, detail, {
            questions: detail.questions.filter(q => !gone.has(q.id)),
            links: detail.links.filter(link => !(link.question_id && gone.has(link.question_id)) &&
                !(link.target && link.target.type === 'question' && gone.has(link.target.id))),
        });
    }

    /* The server's move: the list keeps its places and the questions change seats.
     * `null` when the detail lacks the question or the one it goes after. */
    function moved(detail, op) {
        const p = op.payload || {};
        const question = detail.questions.find(q => q.id === op.entity_id);
        if (!question) return null;
        const siblings = detail.questions.filter(q => q.parent_question_id === question.parent_question_id &&
            (p.kind == null || q.kind === p.kind)).slice().sort(byOrder);
        const ids = siblings.map(q => q.id);
        const after = p.after_question_id == null ? null : p.after_question_id;
        if (ids.indexOf(op.entity_id) === -1 || (after !== null && ids.indexOf(after) === -1)) return null;
        const rest = ids.filter(id => id !== op.entity_id);
        const at = after === null ? 0 : rest.indexOf(after) + 1;
        const desired = rest.slice(0, at).concat([op.entity_id], rest.slice(at));
        const place = new Map(desired.map((id, i) => [id, siblings[i].order_index]));
        if (desired.every((id, i) => id === ids[i])) return detail;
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
            case 'SET_PROJECT_FIELDS': {
                const next = withFields(detail, p.fields, answer.server_revision);
                const own = link => link.target && link.target.type === 'question' &&
                    link.target.project_id === detail.id && link.target.project_title !== next.title;
                return next.links.some(own) ? Object.assign(next, { links: next.links.map(link => (own(link)
                    ? Object.assign({}, link, { target: Object.assign({}, link.target, { project_title: next.title }) })
                    : link)) }) : next;
            }
            case 'DELETE_PROJECT':
                return null;
            case 'CREATE_PROJECT_QUESTION': {
                if (detail.questions.some(q => q.id === op.entity_id)) return detail;
                const parent = p.parent_question_id == null ? null : p.parent_question_id;
                if (parent !== null && !detail.questions.some(q => q.id === parent)) return detail;
                return Object.assign({}, detail,
                    { questions: detail.questions.concat([createdQuestion(detail, op)]) });
            }
            case 'SET_PROJECT_QUESTION_FIELDS': {
                const questions = replaced(detail.questions, op.entity_id,
                    q => withFields(q, p.fields, answer.server_revision));
                const question = questions.find(q => q.id === op.entity_id);
                const names = link => link.target && link.target.type === 'question' && link.target.id === op.entity_id;
                return Object.assign({}, detail, { questions }, question && detail.links.some(names) ? {
                    links: detail.links.map(link => (names(link) ? Object.assign({}, link, { target: Object.assign(
                        {}, link.target, { label: question.statement, kind: question.kind }) }) : link)),
                } : {});
            }
            case 'MOVE_PROJECT_QUESTION':
                return moved(detail, op) || detail;
            case 'DELETE_PROJECT_QUESTION':
                return withoutQuestion(detail, op.entity_id);
            case 'CREATE_PROJECT_LINK': {
                const id = keptLinkId(op, answer);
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
            case 'MOVE_PROJECT_LINK':
                return Object.assign({}, detail, { links: replaced(detail.links, op.entity_id, link => (
                    link.target && link.target.type === 'passage' && link.target.id !== p.passage_id
                        ? withFields(link, { target: movedTarget(op) }, answer.server_revision) : link)) });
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
            color: detail.color, symbol: detail.symbol,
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
        ['title', 'purpose', 'state', 'color', 'symbol'].forEach(function (name) {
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
     * pending removals taken out. `titles` names the Projects this page
     * knows: `get(id)` with every pending operation applied, `before(id, op)`
     * as the Project is when `op` runs.
     */
    function effectiveReferences(rows, target, operations, titles) {
        if (!Array.isArray(rows) || !target) return rows;
        let out = rows.slice();
        /* What a later move must not bring back. */
        const removed = new Set();
        (operations || []).filter(awaitsServer).slice().sort(bySequence).forEach(function (op) {
            const p = op.payload || {};
            if (op.operation === 'DELETE_PROJECT') {
                removed.add(op.entity_id);
                out = out.filter(row => row.project_id !== op.entity_id);
            } else if (op.operation === 'DELETE_PROJECT_LINK') {
                removed.add(op.entity_id);
                out = out.filter(row => row.link_id !== op.entity_id);
            } else if (op.operation === 'DELETE_PROJECT_QUESTION') {
                const known = titles && (typeof titles.before === 'function'
                    ? titles.before(p.project_id, op) : titles.get(p.project_id));
                const gone = subtree((known && known.questions) || [], op.entity_id);
                gone.forEach(id => removed.add(id));
                out = out.filter(row => !gone.has(row.question_id));
            } else if (op.operation === 'SET_PROJECT_LINK_FIELDS' && p.fields && typeof p.fields.role === 'string') {
                out = out.map(row => (row.link_id === op.entity_id ? Object.assign({}, row, { role: p.fields.role }) : row));
            } else if (op.operation === 'SET_PROJECT_QUESTION_FIELDS' && p.fields) {
                out = out.map(row => (row.question_id !== op.entity_id ? row : Object.assign({}, row,
                    typeof p.fields.statement === 'string' ? { question_statement: p.fields.statement } : {},
                    typeof p.fields.kind === 'string' ? { question_kind: p.fields.kind } : {})));
            } else if (op.operation === 'SET_PROJECT_FIELDS' && p.fields) {
                out = out.map(row => (row.project_id !== op.entity_id ? row : Object.assign({}, row,
                    typeof p.fields.title === 'string' ? { project_title: p.fields.title } : {},
                    typeof p.fields.state === 'string' ? { project_state: p.fields.state } : {})));
            } else if (op.operation === 'MOVE_PROJECT_LINK' && target.type === 'passage') {
                if (p.passage_id !== target.id) {
                    out = out.filter(row => row.link_id !== op.entity_id);
                    return;
                }
                if (out.some(row => row.link_id === op.entity_id)) return;
                const known = titles && titles.get(p.project_id);
                const link = known && (known.links || []).find(held => held.id === op.entity_id);
                const row = link ? referenceOf(link, known, op.entity_id, p.project_id) : movedReference(op);
                if (row && !removed.has(row.link_id) && !removed.has(row.project_id) && !removed.has(row.question_id)) {
                    out.push(row);
                }
            } else if (op.operation === 'CREATE_PROJECT_LINK' && p.target && p.target.type === target.type &&
                p.target.id === target.id && !out.some(row => row.link_id === keptLinkId(op, {}))) {
                const known = titles && titles.get(p.project_id);
                if (!known) return;
                const question = p.question_id == null ? null
                    : (known.questions || []).find(q => q.id === p.question_id) || null;
                out.push({
                    link_id: keptLinkId(op, {}), role: text(p.role) || 'related',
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
        'DELETE_PROJECT_QUESTION', 'CREATE_PROJECT_LINK', 'SET_PROJECT_LINK_FIELDS', 'DELETE_PROJECT_LINK',
        'MOVE_PROJECT_LINK']);

    /* Operations that remove a record a Project link names: the server cascades or moves the links. */
    const LINK_TARGET_REMOVALS = Object.freeze(['DELETE_WORK', 'DELETE_PERSON', 'DELETE_CONCEPT', 'DELETE_POSITION',
        'DELETE_ARGUMENT', 'MERGE_WORKS', 'DELETE_PASSAGE', 'DELETE_NOTE']);
    /* Field operations that change the label or kind a Project link shows for its record. */
    const LINK_LABEL_FIELDS = Object.freeze({
        SET_WORK_METADATA_FIELD: ['title'],
        SET_PERSON_METADATA_FIELD: ['first_name', 'last_name'],
        SET_POSITION_FIELD: ['name'],
        SET_NOTE_FIELD: ['title'],
        SET_ARGUMENT_FIELD: ['name', 'kind'],
    });

    /** Whether a Project operation changes what other Projects hold: a link
     * to a question goes with the question, and shows its and its Project's name. */
    function changesLinkedQuestions(op) {
        const name = op && op.operation;
        if (name === 'DELETE_PROJECT' || name === 'DELETE_PROJECT_QUESTION') return true;
        const fields = Object.keys(Object(op && op.payload && op.payload.fields));
        if (name === 'SET_PROJECT_QUESTION_FIELDS') return fields.includes('statement') || fields.includes('kind');
        return name === 'SET_PROJECT_FIELDS' && fields.includes('title');
    }

    /** Whether an operation of another family changes what a Project shows of a linked record. */
    function changesLinkTargets(op) {
        const name = op && op.operation;
        if (LINK_TARGET_REMOVALS.indexOf(name) !== -1 || name === 'SET_CONCEPT_IDENTITY') return true;
        /* A Passage link shows the Passage's title. */
        if (name === 'SET_PASSAGE_FIELDS') return !!(op.payload && op.payload.fields && 'title' in op.payload.fields);
        const fields = Object.prototype.hasOwnProperty.call(LINK_LABEL_FIELDS, name) ? LINK_LABEL_FIELDS[name] : null;
        return !!fields && fields.indexOf(op.payload && op.payload.field) !== -1;
    }

    /* A linked record's fields that only its Research Graph node shows. */
    const GRAPH_NODE_FIELDS = Object.freeze({ SET_WORK_METADATA_FIELD: ['doc_type'] });

    /** Whether an operation of another family changes a linked record's node in the Projects layer only. */
    function changesGraphTargets(op) {
        const name = op && op.operation;
        const fields = Object.prototype.hasOwnProperty.call(GRAPH_NODE_FIELDS, name) ? GRAPH_NODE_FIELDS[name] : null;
        return !!fields && fields.indexOf(op.payload && op.payload.field) !== -1;
    }

    /* The operations that change a Project node or a Project edge of the Research Graph. */
    const GRAPH_CHANGES = Object.freeze(['CREATE_PROJECT', 'SET_PROJECT_FIELDS', 'DELETE_PROJECT',
        'DELETE_PROJECT_QUESTION', 'CREATE_PROJECT_LINK', 'SET_PROJECT_LINK_FIELDS', 'DELETE_PROJECT_LINK',
        'MOVE_PROJECT_LINK']);

    function isRevision(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    function isDetail(value, id) {
        return !!value && value.id === id && Array.isArray(value.questions) && Array.isArray(value.links);
    }

    /* Whether a creation's Project was gone when its answer came. The
     * answer carries what `reconcile` found (`project_absent`), for this tab
     * and for the tabs the answer is relayed to. */
    function absentAtAnswer(op, answer) {
        return typeof answer.project_absent === 'boolean' ? answer.project_absent : op.read_absent === true;
    }

    const KEEP = 'keep';
    const WRITE = 'write';
    const DROP = 'drop';

    /* The record of a detail that an operation names. */
    function recordOf(detail, op) {
        if (op.entity_type === 'project') return detail;
        const rows = op.entity_type === 'project-question' ? detail.questions : detail.links;
        return rows.find(row => row.id === op.entity_id) || null;
    }

    function isNewer(record, ack) {
        return reconcileCore.decideAck({ ackRevision: ack.server_revision, heldRevision: record.revision }) ===
            'superseded';
    }

    /* A copy that is more than this edit behind lacks what other writers saved. */
    function follows(record, ack) {
        const step = ack.server_revision - record.revision;
        return step === 0 || (step === 1 && ack.changed === true);
    }

    /**
     * What an acknowledgement does to a held Project detail.
     *
     * `keep`: the copy already shows the change, or holds a newer revision.
     * `write`: `value` is the copy with the change (`null`: the Project is gone).
     * `drop`: the copy may be newer than the acknowledgement, or cannot take
     * the change. `value` is then the best copy a live page can show until
     * it reads again.
     *
     * An edit is ordered by the revision its record carries. A create
     * carries none: it applies only to a copy read before the operation
     * was queued (`readFirst`). A creation whose Project the server no
     * longer holds (`absentAtAnswer`) writes nothing. A move and a question
     * deletion depend on what the server held when they ran: no copy takes them.
     */
    function planAcknowledged(held, op, ack, readFirst) {
        const answer = ack && typeof ack === 'object' ? ack : {};
        const keep = { action: KEEP, value: held, before: null };
        if (!isProjectOperation(op)) return keep;
        if (op.operation === 'CREATE_PROJECT') {
            return held || answer.changed !== true || absentAtAnswer(op, answer)
                ? keep : { action: WRITE, value: createdProject(op), before: null };
        }
        if (!held || projectIdOf(op) !== held.id) return keep;
        const write = () => ({ action: WRITE, value: applyOperation(held, op, answer), before: held });
        /* An unproven copy keeps the revision it was read at: a later edit
         * from it must name a base the server can refuse. */
        const unproven = () => ({ action: DROP, value: applyOperation(held, op, {}), before: null });
        const record = recordOf(held, op);
        switch (op.operation) {
            case 'DELETE_PROJECT':
                return { action: WRITE, value: null, before: held };
            case 'SET_PROJECT_FIELDS':
            case 'SET_PROJECT_QUESTION_FIELDS':
            case 'SET_PROJECT_LINK_FIELDS':
                if (!record) return keep;
                if (isNewer(record, answer)) return keep;
                return follows(record, answer) ? write() : unproven();
            case 'DELETE_PROJECT_QUESTION':
                /* The server deletes what is under the question when it runs
                 * the deletion. The answer names the question only. */
                return record ? unproven() : keep;
            case 'DELETE_PROJECT_LINK':
                if (answer.link_kept === true) return { action: DROP, value: held, before: null };
                return record ? write() : keep;
            case 'MOVE_PROJECT_LINK':
                if (!record || isNewer(record, answer)) return keep;
                /* The answer names no field of the Passage the link now shows. */
                return record.target && record.target.id !== (op.payload || {}).passage_id ? unproven() : keep;
            case 'CREATE_PROJECT_QUESTION':
                if (record) return keep;
                break;
            case 'CREATE_PROJECT_LINK': {
                const id = keptLinkId(op, answer);
                if (held.links.some(link => link.id === id)) return keep;
                /* The server kept an equal link this copy has not read: its
                 * note and revision are unknown, so the page shows none. */
                if (answer.changed !== true) return { action: DROP, value: held, before: null };
                /* The queued place of a Passage is shortened to fit the queue. */
                if (op.payload && op.payload.target && op.payload.target.type === 'passage') return unproven();
                break;
            }
            case 'MOVE_PROJECT_QUESTION': {
                const next = moved(held, op);
                if (next === held) return keep;
                /* The server moves among the siblings it holds then. The answer carries no order. */
                return unproven();
            }
            default:
                return keep;
        }
        const next = applyOperation(held, op, answer);
        return answer.changed === true && readFirst && next !== held
            ? { action: WRITE, value: next, before: held } : unproven();
    }

    const COUNTS = Object.freeze(['question_count', 'open_question_count', 'open_problem_count', 'link_count']);

    /**
     * What an acknowledgement does to the held Projects list, given the
     * detail's plan. A row carries its Project's revision, which orders a
     * rename. Its counts carry none: they take the detail's counts, and only
     * in a list read before the operation was queued that counted as the
     * detail did before the change. A row that counts as no known detail
     * does is dropped.
     */
    function planIndexAcknowledged(rows, op, ack, readFirst, detailPlan) {
        const answer = ack && typeof ack === 'object' ? ack : {};
        const keep = { action: KEEP, value: rows };
        const projectId = projectIdOf(op);
        if (!Array.isArray(rows) || projectId === null) return keep;
        const at = rows.findIndex(row => row && row.id === projectId);
        const withRow = row => ({ action: WRITE,
            value: (at === -1 ? rows.concat([row]) : rows.map((old, i) => (i === at ? row : old))).sort(byTitle) });
        if (op.operation === 'DELETE_PROJECT') {
            return at === -1 ? keep : { action: WRITE, value: rows.filter((_row, i) => i !== at) };
        }
        if (op.operation === 'CREATE_PROJECT') {
            if (at !== -1) return keep;
            if (absentAtAnswer(op, answer)) return { action: DROP, value: rows };
            const row = summaryOf(createdProject(op));
            return answer.changed === true && readFirst ? withRow(row) : { action: DROP, value: withRow(row).value };
        }
        if (at === -1) return keep;
        if (op.operation === 'SET_PROJECT_FIELDS') {
            if (isNewer(rows[at], answer)) return keep;
            const shown = Object.assign({}, rows[at], summaryFields(op.payload && op.payload.fields));
            return follows(rows[at], answer)
                ? withRow(Object.assign(shown, { revision: answer.server_revision }))
                : { action: DROP, value: withRow(shown).value };
        }
        const plan = detailPlan || { action: KEEP, value: null, before: null };
        const fields = (op.payload && op.payload.fields) || {};
        const counted = op.operation === 'CREATE_PROJECT_QUESTION' || op.operation === 'DELETE_PROJECT_QUESTION' ||
            op.operation === 'CREATE_PROJECT_LINK' || op.operation === 'DELETE_PROJECT_LINK' ||
            (op.operation === 'SET_PROJECT_QUESTION_FIELDS' && ('kind' in fields || 'state' in fields));
        if (!counted) return keep;
        const countsAs = detail => {
            const shown = summaryOf(detail);
            return COUNTS.every(name => rows[at][name] === shown[name]);
        };
        if (plan.action === WRITE && plan.before && plan.value) {
            if (countsAs(plan.value)) return keep;
            /* A row and a detail read at different server states share no
             * baseline: the change to one says nothing about the other. */
            if (!countsAs(plan.before)) return { action: DROP, value: rows };
            const after = summaryOf(plan.value);
            const row = Object.assign({}, rows[at]);
            COUNTS.forEach(function (name) { row[name] = after[name]; });
            return readFirst ? withRow(row) : { action: DROP, value: withRow(row).value };
        }
        /* A detail that cannot be proven proves no count, whatever the answer says changed. */
        if (plan.action === DROP) return { action: DROP, value: rows };
        if (plan.action === KEEP && plan.value) return countsAs(plan.value) ? keep : { action: DROP, value: rows };
        return answer.changed === true ? { action: DROP, value: rows } : keep;
    }

    /**
     * The link the server kept is not always the one this device named: an
     * equal link may exist. What waits for the creation then names the kept link.
     */
    async function adoptStoredLink(data, op) {
        if (op.operation !== 'CREATE_PROJECT_LINK' || data.stored_link_id === op.entity_id) return true;
        try {
            await sync().store.renameProjectLink(op.entity_id, data.stored_link_id);
            return true;
        } catch (_e) {
            return false;
        }
    }

    /* Whether the server holds the Project now; null when it gives no answer. */
    async function projectIsThere(projectId) {
        if (typeof root.prksRequest !== 'function') return null;
        try {
            const answer = await root.prksRequest('/api/projects/' + encodeURIComponent(projectId), { method: 'GET' });
            return answer.status === 200 ? true : answer.status === 404 ? false : null;
        } catch (_e) {
            return null;
        }
    }

    /* A read found no Project while its creation waited. The queue row holds
     * that; the operation in hand can be older. The read may also be older
     * than the creation on the server, so the server is asked once more. The
     * answer then says whether the Project was gone (`project_absent`). */
    async function noteAbsence(data, op) {
        if (op.operation !== 'CREATE_PROJECT') return;
        let noted = op.read_absent === true;
        try {
            const stored = await sync().store.getOperation(op.op_id);
            noted = noted || (!!stored && stored.read_absent === true);
        } catch (_e) {
            // The operation in hand is all there is.
        }
        data.project_absent = noted && await projectIsThere(op.entity_id) !== true;
    }

    /** Apply an acknowledged operation to the cached detail and list. */
    async function reconcile(data, op) {
        if (projectIdOf(op) === null) return true;
        await noteAbsence(data, op);
        if ((op.operation === 'MOVE_PROJECT_LINK' || op.operation === 'SET_PROJECT_LINK_FIELDS') &&
            data.code === 'ACKNOWLEDGED') {
            await sync().store.settleLinkEditBase(op.op_id, data.changed === true);
        }
        return await adoptStoredLink(data, op) && root.prksOfflineReconcileProjectOperation(data, op);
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
    /* An edit queued after a refused move would change the link on the Passage it still names. */
    const moveHandler = Object.freeze({ isResult, terminal, reconcile, failDependentsOnConflict: true });

    /* ---- reads ---- */

    function sync() {
        const runtime = root.prksSync;
        if (!runtime || !runtime.store) throw new Error('Research Projects are not available.');
        return runtime;
    }

    /** Rejects when the queue cannot be read: an empty answer would read as "nothing waits". */
    async function projectOperations() {
        const rows = await sync().store.listOperations();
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
        prksChangesProjectLinkTargets: changesLinkTargets,
        prksChangesProjectGraphTargets: changesGraphTargets,
        prksChangesLinkedProjectQuestions: changesLinkedQuestions,
        prksIsProjectDetailShape: isDetail,
        prksPlanProjectAcknowledgement: planAcknowledged,
        prksPlanProjectIndexAcknowledgement: planIndexAcknowledged,
        prksProjectReferenceChanges: REFERENCE_CHANGES,
        prksProjectGraphChanges: GRAPH_CHANGES,
        prksReconcileProjectOperation: reconcile,
        prksProjectCreateSyncHandler: createHandler,
        prksProjectSyncHandler: handler,
        prksProjectMoveSyncHandler: moveHandler,
    };
    Object.assign(root, api);
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
