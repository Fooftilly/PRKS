/**
 * Work Research Notes and Private Notes: durable whole-document aggregates.
 *
 * Each note body is one conflict unit. Two independent scopes:
 * work-research-note (`text_content`, with canonical markup/index side effects)
 * and work-private-note (`private_notes`, no markup). The browser never parses
 * research markup to decide what an acknowledgement means.
 */
(function (root) {
    'use strict';

    const reconcileCore = root.prksSyncReconcile ||
        (typeof module !== 'undefined' && module.exports && typeof require === 'function'
            ? require('./sync-reconcile.js') : null);
    const operationOrder = op => typeof root.prksOfflineOperationOrder === 'function'
        ? root.prksOfflineOperationOrder(op) : null;

    const RESEARCH_KIND = 'work-research-note';
    const PRIVATE_KIND = 'work-private-note';
    const RESEARCH_OP = 'SET_WORK_RESEARCH_NOTE';
    const PRIVATE_OP = 'SET_WORK_PRIVATE_NOTE';

    const MAX_RESEARCH_BYTES = 32 * 1024 * 1024;
    const MAX_PRIVATE_BYTES = 64 * 1024;

    function utf8Bytes(s) {
        return new TextEncoder().encode(s || '').length;
    }

    function noteKindOf(op) {
        const opType = op && op.operation;
        if (opType === RESEARCH_OP) return RESEARCH_KIND;
        if (opType === PRIVATE_OP) return PRIVATE_KIND;
        return null;
    }

    function noteText(op) {
        return op && op.payload && typeof op.payload.text === 'string' ? op.payload.text : null;
    }

    /* ---- projection shape ---- */
    function stateShape(value, workId) {
        if (!value || typeof value !== 'object') return false;
        if (workId && value.work_id !== workId) return false;
        if (typeof value.work_id !== 'string') return false;
        const r = value.research_note_revision;
        const p = value.private_note_revision;
        return Number.isSafeInteger(r) && r >= 0 && Number.isSafeInteger(p) && p >= 0;
    }

    async function readState(workId, options) {
        const result = await root.prksOfflineReadEntity('work-notes-state', workId,
            '/api/works/' + encodeURIComponent(workId) + '/notes-state', {
                ...options, validate: v => stateShape(v, workId),
            });
        if (result.value !== null && !stateShape(result.value, workId)) {
            await root.prksOfflineInvalidateEntity('work-notes-state', workId);
            return { value: null, source: 'unavailable', cachedAt: null };
        }
        return result;
    }

    /**
     * The acknowledged base a save is measured against.
     *
     * Values come from the canonical Work record and revisions from
     * notes-state. Never from an already-effective Work: overlaying pending
     * text into the base would make A -> B -> A look like a change.
     */
    function acknowledgedNoteBase(work, state) {
        if (!work || typeof work.id !== 'string' || !stateShape(state, work.id)) return null;
        return {
            research: {
                value: typeof work.text_content === 'string' ? work.text_content : '',
                revision: state.research_note_revision,
            },
            private: {
                value: work.private_notes == null ? '' : String(work.private_notes),
                revision: state.private_note_revision,
            },
        };
    }

    /* ---- operations per scope ---- */
    function noteOperations(operations, workId, kind) {
        const opType = kind === RESEARCH_KIND ? RESEARCH_OP : PRIVATE_OP;
        return (operations || []).filter(op => op && op.operation === opType &&
            op.entity_type === 'work' && op.entity_id === workId && op.status !== 'acknowledged');
    }

    /* RAM copy of the durable queue. Overlay helpers are synchronous because
     * first paint cannot await IndexedDB; refreshPending loads this first. */
    let pendingRows = [];

    async function refreshPending() {
        if (!root.prksSync || !root.prksSync.store) {
            pendingRows = [];
            return pendingRows;
        }
        try {
            pendingRows = await root.prksSync.store.listOperations();
        } catch (_e) {
            pendingRows = [];
        }
        return pendingRows;
    }

    /** Fail-closed read for recovery decisions: the rows, or null when they could not be read. */
    async function readPendingSnapshot() {
        if (!root.prksSync || !root.prksSync.store || typeof root.prksSync.store.listOperations !== 'function') return null;
        try {
            const rows = await root.prksSync.store.listOperations();
            return Array.isArray(rows) ? rows : null;
        } catch (_e) {
            return null;
        }
    }

    function pendingText(workId, kind, fallback) {
        const ops = noteOperations(pendingRows, workId, kind);
        if (!ops.length) return fallback;
        const text = noteText(ops[ops.length - 1]);
        return text !== null ? text : fallback;
    }

    /* ---- effective Work overlay (pending note text) ---- */
    function effectiveNoteWork(work, operations) {
        if (!work || typeof work.id !== 'string') return work;
        const rows = operations || pendingRows;
        const pendingResearch = noteOperations(rows, work.id, RESEARCH_KIND);
        const pendingPrivate = noteOperations(rows, work.id, PRIVATE_KIND);
        let out = work;
        if (pendingResearch.length) {
            const text = noteText(pendingResearch[pendingResearch.length - 1]);
            if (text !== null) out = Object.assign({}, out, { text_content: text });
        }
        if (pendingPrivate.length) {
            const text = noteText(pendingPrivate[pendingPrivate.length - 1]);
            if (text !== null) out = Object.assign({}, out, { private_notes: text });
        }
        return out;
    }

    /* Where each body came from: 'server' only when the Work itself was read
     * from the server (or a body is an acknowledgement's text). A body read
     * from cache can be older than the notes-state revision it is joined to. */
    function bodySources(work, source) {
        if (typeof source === 'string') return { research: source, private: source };
        const known = work && work.sources;
        return {
            research: known && typeof known.research === 'string' ? known.research : 'unknown',
            private: known && typeof known.private === 'string' ? known.private : 'unknown',
        };
    }

    function canonicalFrom(work, source) {
        if (!work || typeof work.id !== 'string') return null;
        return {
            id: work.id,
            text_content: typeof work.text_content === 'string' ? work.text_content : '',
            private_notes: work.private_notes == null ? '' : String(work.private_notes),
            sources: bodySources(work, source),
        };
    }

    /**
     * Snapshot acknowledged note bodies before any overlay mutates the Work
     * object. Revisions arrive from notes-state (ensureBase). The two are
     * joined only at save time. `source` is where the Work was read from.
     */
    function rememberCanonical(ctx, work, source) {
        if (!ctx || typeof ctx.setResource !== 'function') return null;
        const existing = ctx.getResource('workNotesCanonical');
        if (existing && existing.id === work.id) return existing;
        const canonical = canonicalFrom(work, source);
        ctx.setResource('workNotesCanonical', canonical);
        return canonical;
    }

    /* A base is server-verified only when its body and its revision both are. */
    function baseSource(stateSource, bodySource) {
        if (stateSource === 'server' && bodySource === 'server') return 'server';
        return stateSource === 'server' || stateSource === 'cache' ? 'cache' : stateSource;
    }

    /* The editor shows an unsettled row's text, typed on that row's base. A
     * newer server revision must not become its edit base, or the next save
     * overwrites a note nobody here has seen. `revision` stays the server's:
     * ACK ordering and recovery verification compare against it. */
    async function keepQueuedBases(base, workId) {
        const rows = await readPendingSnapshot();
        if (!rows) return;
        for (const [kind, slot] of [[RESEARCH_KIND, base.research], [PRIVATE_KIND, base.private]]) {
            for (const op of noteOperations(rows, workId, kind)) {
                if (Number.isSafeInteger(op.base_revision) && op.base_revision < editRevision(slot)) {
                    slot.editRevision = op.base_revision;
                }
            }
        }
    }

    /** The revision a save from this base is measured against. */
    function editRevision(base) {
        return base && Number.isSafeInteger(base.editRevision) ? base.editRevision : base && base.revision;
    }

    async function ensureBase(ctx, work, options) {
        if (!ctx || !work || typeof work.id !== 'string') return null;
        /* A save can outlive the Work that started it. publish:false returns
         * that Work's base without writing the live TabContext; the caller
         * publishes only if that owner may still paint. */
        const deferPublish = !!(options && options.publish === false);
        const canonical = deferPublish
            ? canonicalFrom(work)
            : (rememberCanonical(ctx, work) || canonicalFrom(work));
        if (!canonical) return null;
        /* A pending CREATE_WORK has no server row yet. Hitting notes-state
         * would 404 and trip harness console gates; seed revision 0 locally. */
        let state = null;
        let source = 'unknown';
        if (options && options.pendingCreate) {
            state = {
                work_id: work.id,
                research_note_revision: 0,
                private_note_revision: 0,
            };
            source = 'pending-create';
        } else {
            const result = await readState(work.id);
            state = result && result.value;
            if (result && (result.source === 'server' || result.source === 'cache')) source = result.source;
        }
        const base = acknowledgedNoteBase({
            id: work.id,
            text_content: canonical.text_content,
            private_notes: canonical.private_notes,
        }, state);
        /* Where the revisions and bodies came from. Editor recovery (#466)
         * restores or clears automatically only against a base whose body and
         * revision were both read from the server. */
        if (base) {
            base.research.source = baseSource(source, canonical.sources.research);
            base.private.source = baseSource(source, canonical.sources.private);
            await keepQueuedBases(base, work.id);
        }
        if (!deferPublish && typeof ctx.setResource === 'function') {
            ctx.setResource('workNotesObserved', base);
        }
        return base;
    }

    function observed(ctx, kind) {
        const base = ctx && typeof ctx.getResource === 'function'
            ? ctx.getResource('workNotesObserved') : null;
        if (!base) return null;
        return kind === PRIVATE_KIND ? base.private : base.research;
    }

    function acceptAck(ctx, event) {
        if (!ctx || !event || !event.acknowledged || !event.op) return;
        const op = event.op;
        if (op.operation !== RESEARCH_OP && op.operation !== PRIVATE_OP) return;
        const work = ctx.getEntity && ctx.getEntity('work');
        if (!work || work.id !== op.entity_id) return;
        const text = noteText(op);
        if (text === null) return;
        const rev = event.acknowledged.server_revision;
        if (!Number.isSafeInteger(rev) || rev < 0) return;
        const canonical = ctx.getResource && ctx.getResource('workNotesCanonical');
        const observed = ctx.getResource && ctx.getResource('workNotesObserved');
        const held = observed ? (op.operation === RESEARCH_OP ? observed.research : observed.private) : null;
        const field = op.operation === RESEARCH_OP ? 'text_content' : 'private_notes';
        /* Shared ordering rule (#1425, #1105). The observed base's revision
         * proves an older ACK superseded: the Work body, canonical body and
         * base all stay on the newer text. Without a base, the Work body is
         * proven by its read time; an unproven body is patched and re-read. */
        const plan = reconcileCore.planAck({
            ackRevision: rev,
            heldRevision: held && reconcileCore.isRevision(held.revision) ? held.revision : null,
            agrees: (work[field] == null ? '' : String(work[field])) === text,
            observedOrder: reconcileCore.observedOrder(work),
            operationOrder: operationOrder(op),
        });
        if (plan === 'superseded') return;
        const fence = advanceNoteFence(ctx, work.id, field);
        if (plan === 'unproven') rereadNoteBody(ctx, work.id, field, fence);
        if (op.operation === RESEARCH_OP) {
            work.text_content = text;
            const refs = event.acknowledged.research_refs;
            if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
                work.research_refs = refs;
            }
            if (canonical && canonical.id === op.entity_id) {
                canonical.text_content = text;
                if (canonical.sources) canonical.sources.research = 'server';
            }
        } else {
            work.private_notes = text;
            if (canonical && canonical.id === op.entity_id) {
                canonical.private_notes = text;
                if (canonical.sources) canonical.sources.private = 'server';
            }
        }
        const base = ctx.getResource && ctx.getResource('workNotesObserved');
        if (base) {
            const slot = op.operation === RESEARCH_OP ? base.research : base.private;
            if (slot) {
                slot.value = text;
                slot.revision = rev;
                slot.source = 'server';
                delete slot.editRevision;
            }
        }
    }

    /* Each accepted note ACK advances its field's fence for this owner and
     * Work. The fence is keyed by the owner, not by the Work object: a source
     * re-read replaces the Work object without touching its notes, and must
     * not cancel a note re-read, while a later note ACK must. */
    const noteFences = new WeakMap();

    function noteFence(ctx, workId, field) {
        const fences = noteFences.get(ctx);
        return fences ? fences.get(String(workId) + '\u0000' + field) || null : null;
    }

    function advanceNoteFence(ctx, workId, field) {
        let fences = noteFences.get(ctx);
        if (!fences) {
            fences = new Map();
            noteFences.set(ctx, fences);
        }
        const fence = {};
        fences.set(String(workId) + '\u0000' + field, fence);
        return fence;
    }

    /* The open editor for this note decides whether a corrective body may
     * become its save base. A clean editor takes the body and its revision
     * together; an editor with typing, a save in flight, or text other than
     * what the ACK left keeps its old base, so its next save conflicts with
     * the newer note instead of overwriting it unseen. Returns the editor to
     * write the body into, `true` when there is none, or null to keep. */
    function editorFor(ctx, workId, field, shown) {
        if (field === 'text_content') {
            const notes = ctx.getResource && ctx.getResource('workNotes');
            const mounted = !!(notes && notes.editor && String(notes.workId) === String(workId));
            if (mounted && (notes.drafting || notes.pendingSave ||
                typeof notes.editor.value !== 'function' || notes.editor.value() !== shown ||
                typeof root.prksResearchNotesApplyText !== 'function')) return null;
            /* Last, because it retires the tab's clean session for the old
             * text: a remount must not bring that text back over the body. */
            if (typeof root.prksResearchNotesAdoptBody === 'function' &&
                !root.prksResearchNotesAdoptBody(ctx, workId, shown)) return null;
            return mounted ? notes : true;
        }
        /* Reminders keep a live session while their editor is open. */
        const session = ctx.ui ? ctx.ui.workPrivateNoteSession : null;
        return session && String(session.entityId) === String(workId) && !session.retired ? null : true;
    }

    /* An unproven ACK was written into this owner's Work: take the body the
     * server holds now, with the revision it belongs to, unless the owner
     * moved to another Work or a later ACK for this note landed meanwhile.
     *
     * notes-state is read before the Work, so the body is never older than the
     * revision paired with it. A save in between can only pair a newer body
     * with an older revision, which conflicts; the reverse order could pair an
     * older body with a newer revision and overwrite a save never shown. */
    function rereadNoteBody(ctx, workId, field, fence, expectedShown, gate) {
        if (typeof root.prksOfflineReadEntity !== 'function') return;
        /* A refresh or reopen of the same Work starts a new route generation
         * with its own note and base; this read belongs to the old one. */
        const generation = ctx.generation;
        const revisionKey = field === 'private_notes' ? 'private_note_revision' : 'research_note_revision';
        const fresh = { dedupe: false };
        void reconcileCore.adoptFresh(
            async () => {
                const state = await readState(workId, { requestPolicy: fresh });
                if (!state || state.source !== 'server' || !state.value) return null;
                const read = await root.prksOfflineReadEntity('work', workId,
                    '/api/works/' + encodeURIComponent(workId),
                    { validate: value => !!value && value.id === workId, requestPolicy: fresh });
                if (!read || read.source !== 'server' || !read.value) return null;
                return { source: 'server', value: { work: read.value, revision: state.value[revisionKey] } };
            },
            () => {
                if (ctx.destroyed || ctx.generation !== generation) return null;
                const current = ctx.getEntity && ctx.getEntity('work');
                return current && current.id === workId ? noteFence(ctx, workId, field) : null;
            },
            fence,
            ({ work: read, revision }) => {
                const work = ctx.getEntity('work');
                const body = read[field] == null ? '' : String(read[field]);
                const shown = typeof expectedShown === 'string' ? expectedShown
                    : work[field] == null ? '' : String(work[field]);
                const editor = editorFor(ctx, workId, field, shown);
                if (!editor) return;
                if (gate && typeof gate.accept === 'function' && !gate.accept()) return;
                work[field] = field === 'private_notes' ? (read[field] == null ? null : body) : body;
                /* The references are resolved against the body: B's text
                 * never renders with the links resolved for A. */
                if (field === 'text_content') {
                    const refs = read.research_refs;
                    if (refs && typeof refs === 'object' && !Array.isArray(refs)) work.research_refs = refs;
                    else delete work.research_refs;
                }
                const canonical = ctx.getResource && ctx.getResource('workNotesCanonical');
                if (canonical && canonical.id === workId) canonical[field] = body;
                /* The next save is measured against the body now shown. */
                const base = ctx.getResource && ctx.getResource('workNotesObserved');
                const slot = base ? (field === 'private_notes' ? base.private : base.research) : null;
                if (slot) {
                    slot.value = body;
                    slot.revision = revision;
                    slot.source = 'server';
                    delete slot.editRevision;
                }
                /* Last, so its preview renders with the references above. */
                if (editor !== true) root.prksResearchNotesApplyText(editor, body);
                if (gate && typeof gate.applied === 'function') gate.applied();
            });
    }

    /**
     * A discarded save leaves the editor on text the server never stored.
     * The editor takes the server's body and revision only while it still
     * shows `shown`. An optional `gate.accept()` can still refuse the body
     * and revision at that moment; `gate.applied()` runs once both are taken.
     */
    function adoptServerNote(ctx, workId, kind, shown, gate) {
        if (!ctx || ctx.destroyed) return;
        const field = kind === PRIVATE_KIND ? 'private_notes' : 'text_content';
        rereadNoteBody(ctx, workId, field, advanceNoteFence(ctx, workId, field), shown, gate);
    }

    /**
     * One acknowledgement subscription per owner route. It patches the
     * owner's Work entity, canonical bodies, and observed base whether or not
     * a notes editor is mounted, so it is not an editor session and not a
     * registry slot. registerCleanup ties it to the route: beginRoute, cold
     * park, and destroy stop it; warm park keeps it, so an acknowledgement
     * received while parked is on the entity at resume.
     */
    /* A Work route's sync subscriber is removed on cold park. Keep a small,
     * memory-only record of the exact successfully ACKed private-note op so a
     * later route generation can edit its carried text against that ACK's
     * revision, rather than conflicting with its own save. Never infer an ACK
     * from route body/revision, and never retain private-note text here. */
    const privateNoteAcks = new Map();
    let privateNoteAcksBound = false;

    function rememberPrivateNoteAck(event) {
        const op = event && event.op;
        const ack = event && event.acknowledged;
        if (!op || !ack || op.operation !== PRIVATE_OP ||
            ack.code !== 'ACKNOWLEDGED' || ack.note_kind !== PRIVATE_KIND ||
            ack.work_id !== op.entity_id ||
            typeof op.op_id !== 'string' ||
            !Number.isSafeInteger(op.base_revision) || op.base_revision < 0 ||
            !Number.isSafeInteger(ack.server_revision) ||
            ack.server_revision < op.base_revision) return;
        privateNoteAcks.delete(op.op_id);
        privateNoteAcks.set(op.op_id, {
            entityId: String(op.entity_id),
            baseRevision: op.base_revision,
            revision: ack.server_revision,
        });
        if (privateNoteAcks.size > 64) {
            privateNoteAcks.delete(privateNoteAcks.keys().next().value);
        }
    }

    function acknowledgedPrivateNote(opId) {
        const ack = privateNoteAcks.get(opId);
        return ack ? Object.assign({}, ack) : null;
    }

    /* Another tab sent a Research Note. Its ACK is this owner's when this
     * owner queued the row, or when the editor shows that body and holds
     * nothing newer. Any other tab keeps its base, so its stale edit is
     * still refused. */
    function ownsRelayedAck(ctx, event) {
        const op = event.op;
        if (!op || op.operation !== RESEARCH_OP) return false;
        if (typeof root.prksResearchNotesOwnsOperation === 'function' &&
            root.prksResearchNotesOwnsOperation(ctx, op.entity_id, op.op_id)) return true;
        const notes = ctx.getResource && ctx.getResource('workNotes');
        return !!(notes && notes.editor && typeof notes.editor.value === 'function' &&
            String(notes.workId) === String(op.entity_id) && !notes.drafting && !notes.pendingSave &&
            notes.editor.value() === noteText(op));
    }

    const syncBoundOwners = new WeakSet();

    function bindSync(ctx) {
        if (!ctx || ctx.destroyed || typeof ctx.registerCleanup !== 'function') return;
        if (syncBoundOwners.has(ctx)) return;
        if (!root.prksSync || typeof root.prksSync.subscribe !== 'function') return;
        if (!privateNoteAcksBound) {
            root.prksSync.subscribe(rememberPrivateNoteAck);
            privateNoteAcksBound = true;
        }
        const stop = root.prksSync.subscribe(function (event) {
            if (event && event.acknowledged) acceptAck(ctx, event);
            else if (event && event.relayed && ownsRelayedAck(ctx, event.relayed)) acceptAck(ctx, event.relayed);
            void refreshPending();
        });
        syncBoundOwners.add(ctx);
        ctx.registerCleanup(function () {
            syncBoundOwners.delete(ctx);
            if (typeof stop === 'function') stop();
        });
    }

    /* ---- save boundary ---- */
    async function saveWorkNote(workId, kind, text, observed, options) {
        if (!root.prksSync || !root.prksSync.store) return { code: 'unavailable' };
        const op = kind === RESEARCH_KIND ? RESEARCH_OP : PRIVATE_OP;
        if (!workId || typeof text !== 'string') return { code: 'invalid_envelope' };
        const limit = kind === RESEARCH_KIND ? MAX_RESEARCH_BYTES : MAX_PRIVATE_BYTES;
        if (utf8Bytes(text) > limit) return { code: 'too-long' };
        if (!observed || typeof observed.value !== 'string' ||
            !Number.isSafeInteger(observed.revision) || observed.revision < 0) {
            return { code: 'unknown_base' };
        }
        let row;
        try {
            row = await root.prksSync.store.saveWorkNote(workId, op, text,
                { value: observed.value, revision: editRevision(observed) }, options);
        } catch (e) {
            return { code: (e && e.prksLocalStoreCode) || 'failed',
                error: (e && e.message) || 'Store refused write.' };
        }
        root.prksSync.changed();
        /* opId: the queued row holding exactly this body, or null when the
         * body equals the acknowledged base and nothing was queued. */
        return { code: 'saved', opId: row && typeof row.op_id === 'string' ? row.op_id : null };
    }

    /* ---- sync handler (compact; server guarantees value_omitted) ---- */
    function isResult(data, op) {
        if (!data || data.work_id !== op.entity_id || !data.note_kind) return false;
        const expectedKind = noteKindOf(op);
        if (!expectedKind || data.note_kind !== expectedKind) return false;
        const has = key => Object.prototype.hasOwnProperty.call(data, key);
        switch (data.code) {
            case 'ACKNOWLEDGED':
                return typeof data.changed === 'boolean' &&
                    Number.isSafeInteger(data.server_revision) &&
                    data.server_revision >= 0 &&
                    data.value_omitted === true &&
                    !has('text') && !has('current_value');
            case 'REVISION_CONFLICT':
            case 'FUTURE_REVISION':
                return Number.isSafeInteger(data.current_revision) &&
                    data.current_revision >= 0 &&
                    Number.isSafeInteger(data.current_bytes) && data.current_bytes >= 0 &&
                    Number.isSafeInteger(data.requested_bytes) && data.requested_bytes >= 0 &&
                    !has('text') && !has('current_value') && !has('current_preview');
            case 'ENTITY_NOT_FOUND':
                return true;
            default:
                return false;
        }
    }

    function terminal(data) {
        const out = { code: data.code };
        for (const k of ['current_revision', 'current_bytes', 'requested_bytes']) {
            if (Object.prototype.hasOwnProperty.call(data, k)) out[k] = data[k];
        }
        return { conflict: out };
    }

    const handler = {
        isResult,
        terminal,
        reconcile: (data, op) => {
            if (!data || data.code !== 'ACKNOWLEDGED') return true;
            if (op.operation === RESEARCH_OP) {
                return root.prksOfflineReconcileWorkNote(data, op);
            }
            return root.prksOfflineReconcilePrivateNote(data, op);
        },
    };

    /* A remount may read the previous server body after a same-tab save ACK.
     * Only carry a settled local body when the source, tab, revision and
     * canonical base prove that the read is stale. Browser presentation
     * delegates to this pure Work-note rule; Node exercises it directly. */
    function prksWorkPrivateNoteNeedsCommittedHandoff(family, existing, ctx, id, initialText, carried) {
        if (carried || family.entityType !== 'work' || !existing ||
            existing.retired || existing.dirty || existing.promise ||
            existing.state !== 'committed' ||
            String(existing.entityId) !== String(id) ||
            String(existing.ownerTabId) !== String(ctx.tabId) ||
            !Number.isSafeInteger(existing.settledSaveToken) ||
            existing.settledSaveToken <= 0 ||
            existing.settledSaveToken !== existing.latestSaveToken) return false;
        const base = existing.settledBase;
        const canonical = ctx.getResource && ctx.getResource('workNotesCanonical');
        if (!base || typeof base.value !== 'string' ||
            !Number.isSafeInteger(base.revision) || base.revision < 0 ||
            !canonical || String(canonical.id) !== String(id) ||
            !canonical.sources || canonical.sources.private !== 'server' ||
            canonical.private_notes !== base.value ||
            canonical.private_notes === String(existing.draftText)) return false;
        /* Read the body before overlay, not initialText: initialText may already
         * be this pane's queued text. A different body cannot be proved stale;
         * it could be another device's newer save. */
        const painted = String(initialText == null ? '' : initialText);
        if (painted !== base.value && painted !== String(existing.draftText)) return false;
        const observed = ctx.getResource && ctx.getResource('workNotesObserved');
        const rev = observed && observed.private ? observed.private.revision : null;
        return !Number.isSafeInteger(rev) || rev <= base.revision + 1;
    }

    Object.assign(root, {
        PRKS_MAX_RESEARCH_NOTE_BYTES: MAX_RESEARCH_BYTES,
        PRKS_MAX_PRIVATE_NOTE_BYTES: MAX_PRIVATE_BYTES,
        PRKS_WORK_RESEARCH_NOTE_KIND: RESEARCH_KIND,
        PRKS_WORK_PRIVATE_NOTE_KIND: PRIVATE_KIND,
        prksNoteStateShape: stateShape,
        prksReadWorkNotesState: readState,
        prksAcknowledgedWorkNoteBase: acknowledgedNoteBase,
        prksEffectiveNoteWork: effectiveNoteWork,
        prksWorkNoteOperations: noteOperations,
        prksRefreshPendingWorkNotes: refreshPending,
        prksReadPendingWorkNotesSnapshot: readPendingSnapshot,
        prksPendingWorkNoteText: pendingText,
        prksPendingWorkNoteRows: function (workId, kind) { return noteOperations(pendingRows, workId, kind); },
        prksApplyPendingWorkNotes: function (work) { return effectiveNoteWork(work, pendingRows); },
        prksRememberWorkNotesCanonical: rememberCanonical,
        prksEnsureWorkNotesBase: ensureBase,
        prksWorkNoteObserved: observed,
        prksWorkNoteEditRevision: editRevision,
        prksAdoptServerWorkNote: adoptServerNote,
        prksBindWorkNotesSync: bindSync,
        prksAcknowledgedWorkPrivateNote: acknowledgedPrivateNote,
        prksWorkPrivateNoteNeedsCommittedHandoff: prksWorkPrivateNoteNeedsCommittedHandoff,
        prksSaveWorkNoteDurably: saveWorkNote,
        prksNoteSyncHandler: handler,
    });
})(typeof window === 'undefined' ? globalThis : window);
