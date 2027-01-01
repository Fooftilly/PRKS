/**
 * Work Research Notes and Private Notes: durable whole-document aggregates.
 *
 * Each note body is one conflict unit. Two independent scopes:
 * work-research-note (`text_content`, with canonical markup/index side effects)
 * and work-private-note (`private_notes`, no markup). The browser never parses
 * research markup to decide what an acknowledgement means.
 *
 * The text of a free Note (`N-…`) is the same kind of body: the same editor,
 * base, ACK and recovery rules hold for it. Its page keeps it as the pane's
 * `note` entity in the shape of a Work (`prksNoteAsWork`), and its operation is
 * SET_NOTE_FIELD with the field `text`.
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

    const isFreeNote = id => typeof root.prksIsNoteId === 'function' && root.prksIsNoteId(id);

    /** The Work or the free Note of a pane, whose text the notes editor shows. */
    function noteOwner(ctx) {
        return ctx && typeof ctx.getEntity === 'function' ? ctx.getEntity('work') || ctx.getEntity('note') || null : null;
    }

    /** A save of a body that the notes editor shows. */
    function isBodyOperation(op) {
        return !!op && (op.operation === RESEARCH_OP ||
            (op.operation === 'SET_NOTE_FIELD' && !!op.payload && op.payload.field === 'text'));
    }

    function noteKindOf(op) {
        const opType = op && op.operation;
        if (isBodyOperation(op)) return RESEARCH_KIND;
        if (opType === PRIVATE_OP) return PRIVATE_KIND;
        return null;
    }

    function noteText(op) {
        const text = op && op.payload ? (op.operation === 'SET_NOTE_FIELD' ? op.payload.value : op.payload.text) : null;
        return typeof text === 'string' ? text : null;
    }

    /* ---- projection shape ---- */
    function isRevision(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    /**
     * The acknowledged base a save is measured against: each body with the
     * revision the Work detail carried beside it. A revision from any other
     * read can pair an older body with a newer revision. Never from an
     * already-effective Work: overlaying pending text into the base would
     * make A -> B -> A look like a change.
     */
    function acknowledgedNoteBase(work) {
        if (!work || typeof work.id !== 'string' ||
            !isRevision(work.research_note_revision) || !isRevision(work.private_note_revision)) return null;
        return {
            research: {
                value: typeof work.text_content === 'string' ? work.text_content : '',
                revision: work.research_note_revision,
            },
            private: {
                value: work.private_notes == null ? '' : String(work.private_notes),
                revision: work.private_note_revision,
            },
        };
    }

    /* ---- operations per scope ---- */
    function noteOperations(operations, workId, kind) {
        const type = isFreeNote(workId) ? 'note' : 'work';
        return (operations || []).filter(op => op && noteKindOf(op) === kind &&
            op.entity_type === type && op.entity_id === workId && op.status !== 'acknowledged');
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
     * from the server (or a body is an acknowledgement's text). */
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
            research_note_revision: work.research_note_revision,
            private_notes: work.private_notes == null ? '' : String(work.private_notes),
            private_note_revision: work.private_note_revision,
            sources: bodySources(work, source),
        };
    }

    const NOTE_FIELDS = [
        ['text_content', 'research_note_revision', 'research'],
        ['private_notes', 'private_note_revision', 'private'],
    ];

    /**
     * Snapshot acknowledged note bodies, each with its revision, before any
     * overlay mutates the Work object. `source` is where the Work was read
     * from. A later read of the same Work (a `source` is given) replaces a
     * note only with a higher revision, body and revision together: the
     * retained copy can hold an ACK the read predates. A server read of
     * the held pair verifies it.
     */
    function rememberCanonical(ctx, work, source) {
        if (!ctx || typeof ctx.setResource !== 'function') return null;
        const existing = ctx.getResource('workNotesCanonical');
        if (existing && existing.id === work.id) {
            if (typeof source !== 'string') return existing;
            const read = canonicalFrom(work, source);
            for (const [body, revision, kind] of NOTE_FIELDS) {
                if (!isRevision(read[revision])) continue;
                if (read[revision] === existing[revision]) {
                    if (read.sources[kind] === 'server' && read[body] === existing[body] && existing.sources) {
                        existing.sources[kind] = 'server';
                    }
                    continue;
                }
                if (!isRevision(existing[revision]) || read[revision] > existing[revision]) {
                    existing[body] = read[body];
                    existing[revision] = read[revision];
                    if (existing.sources) existing.sources[kind] = read.sources[kind];
                }
            }
            return existing;
        }
        const canonical = canonicalFrom(work, source);
        ctx.setResource('workNotesCanonical', canonical);
        return canonical;
    }

    /* A base is server-verified only when the Work holding it was read from the server. */
    function baseSource(bodySource) {
        return bodySource === 'server' ? 'server' : 'cache';
    }

    /* The editor shows an unsettled row's text, typed on that row's base. A
     * newer server revision must not become its edit base, or the next save
     * overwrites a note nobody here has seen. `revision` stays the server's:
     * ACK ordering and recovery verification compare against it. */
    function keepQueuedBases(base, workId, rows) {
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
        /* A pending CREATE_WORK has no server row yet: a note starts at
         * revision 0 until an ACK gives it one. */
        const pendingCreate = !!(options && options.pendingCreate);
        /* Read before the base is taken, with no await after it: an ACK
         * accepted during this read moves the canonical note, and a base
         * copied before it would publish the older revision. */
        const rows = await readPendingSnapshot();
        const unsent = {
            research: pendingCreate && !isRevision(canonical.research_note_revision),
            private: pendingCreate && !isRevision(canonical.private_note_revision),
        };
        const base = acknowledgedNoteBase({
            ...canonical,
            research_note_revision: unsent.research ? 0 : canonical.research_note_revision,
            private_note_revision: unsent.private ? 0 : canonical.private_note_revision,
        });
        /* Editor recovery (#466) restores or clears automatically only against
         * a base read from the server. */
        if (base) {
            base.research.source = unsent.research ? 'pending-create' : baseSource(canonical.sources.research);
            base.private.source = unsent.private ? 'pending-create' : baseSource(canonical.sources.private);
            keepQueuedBases(base, work.id, rows);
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

    /** `own` is false for the answer to another tab's save, which never moves this pane's edit base. */
    function acceptAck(ctx, event, own = true) {
        if (!ctx || !event || !event.acknowledged || !event.op) return;
        const op = event.op;
        const research = isBodyOperation(op);
        if (!research && op.operation !== PRIVATE_OP) return;
        const work = noteOwner(ctx);
        if (!work || work.id !== op.entity_id) return;
        const text = noteText(op);
        if (text === null) return;
        const rev = event.acknowledged.server_revision;
        if (!Number.isSafeInteger(rev) || rev < 0) return;
        const canonical = ctx.getResource && ctx.getResource('workNotesCanonical');
        const observed = ctx.getResource && ctx.getResource('workNotesObserved');
        const held = observed ? (research ? observed.research : observed.private) : null;
        const field = research ? 'text_content' : 'private_notes';
        const revisionKey = research ? 'research_note_revision' : 'private_note_revision';
        /** @type {number | null} */
        let heldRevision = null;
        for (const revision of [
            held ? held.revision : null,
            work[revisionKey],
            canonical && canonical.id === op.entity_id ? canonical[revisionKey] : null,
        ]) {
            if (reconcileCore.isRevision(revision) && (heldRevision === null || revision > heldRevision)) {
                heldRevision = revision;
            }
        }
        /* Shared ordering rule (#1425, #1105). A held revision (base, Work or
         * canonical copy) proves an older ACK superseded: all three stay on
         * the newer text. Without one, the Work body is proven by its read
         * time; an unproven body is patched and re-read. */
        const plan = reconcileCore.planAck({
            ackRevision: rev,
            heldRevision,
            agrees: (work[field] == null ? '' : String(work[field])) === text,
            observedOrder: reconcileCore.observedOrder(work),
            operationOrder: operationOrder(op),
        });
        if (plan === 'superseded') {
            /* The pane may still show this save's text over a newer note, or
             * hold its row's edit base. The row must have left the pending
             * rows first; rows that cannot be read may hold an unsent note. */
            if (work[field] !== text || (held && held.editRevision !== undefined)) {
                void readPendingSnapshot().then(rows => {
                    if (!rows || ctx.destroyed) return;
                    pendingRows = rows;
                    const takeNewer = research ? root.prksTakeNewerResearchNote : root.prksTakeNewerReminders;
                    if (takeNewer) takeNewer(ctx, op.entity_id, { value: text });
                });
            }
            return;
        }
        if (!own) return;
        const fence = advanceNoteFence(ctx, work.id, field);
        if (plan === 'unproven') rereadNoteBody(ctx, work.id, field, fence);
        if (research) {
            work.text_content = text;
            work.research_note_revision = rev;
            const refs = event.acknowledged.research_refs;
            if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
                work.research_refs = refs;
            }
            if (canonical && canonical.id === op.entity_id) {
                canonical.text_content = text;
                canonical.research_note_revision = rev;
                if (canonical.sources) canonical.sources.research = 'server';
            }
        } else {
            work.private_notes = text;
            work.private_note_revision = rev;
            if (canonical && canonical.id === op.entity_id) {
                canonical.private_notes = text;
                canonical.private_note_revision = rev;
                if (canonical.sources) canonical.sources.private = 'server';
            }
        }
        const base = ctx.getResource && ctx.getResource('workNotesObserved');
        if (base) {
            const slot = research ? base.research : base.private;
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
                typeof notes.editor.value !== 'function' ||
                root.prksNoteSave.noteText(notes.editor.value()) !== root.prksNoteSave.noteText(shown) ||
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

    /** The Work, or the free Note in the shape of one, that holds a body. */
    async function readNoteOwner(id, options) {
        const free = isFreeNote(id);
        const read = await root.prksOfflineReadEntity(free ? 'note' : 'work', id,
            (free ? '/api/notes/' : '/api/works/') + encodeURIComponent(id), options);
        return free && read && read.value ? Object.assign({}, read, { value: root.prksNoteAsWork(read.value) }) : read;
    }

    /* An unproven ACK was written into this owner's Work: take the body the
     * server holds now, with the revision the same read gives it, unless the
     * owner moved to another Work or a later ACK for this note landed
     * meanwhile. */
    function rereadNoteBody(ctx, workId, field, fence, expectedShown, gate) {
        if (typeof root.prksOfflineReadEntity !== 'function') return;
        /* A refresh or reopen of the same Work starts a new route generation
         * with its own note and base; this read belongs to the old one. */
        const generation = ctx.generation;
        const revisionKey = field === 'private_notes' ? 'private_note_revision' : 'research_note_revision';
        const fresh = { dedupe: false };
        void reconcileCore.adoptFresh(
            async () => {
                const read = await readNoteOwner(workId, { validate: value => !!value && value.id === workId, requestPolicy: fresh });
                if (!read || read.source !== 'server' || !read.value || !isRevision(read.value[revisionKey])) return null;
                return { source: 'server', value: { work: read.value, revision: read.value[revisionKey] } };
            },
            () => {
                if (ctx.destroyed || ctx.generation !== generation) return null;
                const current = noteOwner(ctx);
                return current && current.id === workId ? noteFence(ctx, workId, field) : null;
            },
            fence,
            ({ work: read, revision }) => {
                const work = noteOwner(ctx);
                const body = read[field] == null ? '' : String(read[field]);
                const shown = typeof expectedShown === 'string' ? expectedShown
                    : work[field] == null ? '' : String(work[field]);
                const editor = editorFor(ctx, workId, field, shown);
                if (!editor) return;
                if (gate && typeof gate.accept === 'function' && !gate.accept()) return;
                work[field] = field === 'private_notes' ? (read[field] == null ? null : body) : body;
                work[revisionKey] = revision;
                /* The references are resolved against the body: B's text
                 * never renders with the links resolved for A. */
                if (field === 'text_content') {
                    const refs = read.research_refs;
                    if (refs && typeof refs === 'object' && !Array.isArray(refs)) work.research_refs = refs;
                    else delete work.research_refs;
                }
                const canonical = ctx.getResource && ctx.getResource('workNotesCanonical');
                if (canonical && canonical.id === workId) {
                    canonical[field] = body;
                    canonical[revisionKey] = revision;
                }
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
                if (editor !== true) {
                    if (gate && gate.keepPlace) root.prksResearchNotesApplyInPlace(editor, body);
                    else root.prksResearchNotesApplyText(editor, body);
                }
                if (gate && typeof gate.applied === 'function') gate.applied();
            });
    }

    /**
     * A discarded save leaves the editor on text the server never stored.
     * The editor takes the server's body and revision only while it still
     * shows `shown`. An optional `gate.accept()` can still refuse the body
     * and revision at that moment; `gate.applied()` runs once both are taken.
     * `gate.keepPlace` leaves the caret, the scroll position and the undo steps.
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
    let noteAcksBound = false;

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

    /* The pane that wrote a note may be on another page when its answer comes. */
    function rememberBodyAck(event) {
        const answer = event && (event.acknowledged ? event : event.relayed);
        const revision = answer && answer.acknowledged && answer.acknowledged.server_revision;
        if (isRevision(revision) && typeof root.prksResearchNotesAcknowledged === 'function') {
            root.prksResearchNotesAcknowledged(answer.op, revision);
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
        if (!isBodyOperation(op)) return false;
        if (typeof root.prksResearchNotesOwnsOperation === 'function' &&
            root.prksResearchNotesOwnsOperation(ctx, op.entity_id, op.op_id)) return true;
        const notes = ctx.getResource && ctx.getResource('workNotes');
        return !!(notes && notes.editor && typeof notes.editor.value === 'function' &&
            String(notes.workId) === String(op.entity_id) && !notes.drafting && !notes.pendingSave &&
            root.prksNoteSave.noteText(notes.editor.value()) === noteText(op));
    }

    const syncBoundOwners = new WeakSet();

    function bindSync(ctx) {
        if (!ctx || ctx.destroyed || typeof ctx.registerCleanup !== 'function') return;
        if (syncBoundOwners.has(ctx)) return;
        if (!root.prksSync || typeof root.prksSync.subscribe !== 'function') return;
        if (!noteAcksBound) {
            root.prksSync.subscribe(event => { rememberPrivateNoteAck(event); rememberBodyAck(event); });
            noteAcksBound = true;
        }
        const stop = root.prksSync.subscribe(function (event) {
            if (event && event.acknowledged) acceptAck(ctx, event);
            else if (event && event.relayed) acceptAck(ctx, event.relayed, ownsRelayedAck(ctx, event.relayed));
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
            const base = { value: observed.value, revision: editRevision(observed) };
            row = isFreeNote(workId)
                ? await root.prksSync.store.saveNoteField(workId, 'text', text, base)
                : await root.prksSync.store.saveWorkNote(workId, op, text, base, options);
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
            canonical.private_notes === String(existing.text)) return false;
        /* Read the body before overlay, not initialText: initialText may already
         * be this pane's queued text. A different body cannot be proved stale;
         * it could be another device's newer save. */
        const painted = String(initialText == null ? '' : initialText);
        if (painted !== base.value && painted !== String(existing.text)) return false;
        const observed = ctx.getResource && ctx.getResource('workNotesObserved');
        const rev = observed && observed.private ? observed.private.revision : null;
        return !Number.isSafeInteger(rev) || rev <= base.revision + 1;
    }

    Object.assign(root, {
        PRKS_MAX_RESEARCH_NOTE_BYTES: MAX_RESEARCH_BYTES,
        PRKS_MAX_PRIVATE_NOTE_BYTES: MAX_PRIVATE_BYTES,
        PRKS_WORK_RESEARCH_NOTE_KIND: RESEARCH_KIND,
        PRKS_WORK_PRIVATE_NOTE_KIND: PRIVATE_KIND,
        prksAcknowledgedWorkNoteBase: acknowledgedNoteBase,
        prksEffectiveNoteWork: effectiveNoteWork,
        prksWorkNoteOperations: noteOperations,
        prksNoteOwner: noteOwner,
        prksReadNoteOwner: readNoteOwner,
        prksIsNoteBodyOperation: isBodyOperation,
        prksNoteBodyOf: noteText,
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
